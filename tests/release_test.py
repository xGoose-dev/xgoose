import importlib.util
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch
import zipfile

SOURCE = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('package_chrome', SOURCE / 'scripts/package-chrome.py')
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)
skills_spec = importlib.util.spec_from_file_location('sync_builtin_skills', SOURCE / 'scripts/sync-builtin-skills.py')
sync_skills = importlib.util.module_from_spec(skills_spec)
skills_spec.loader.exec_module(sync_skills)


class ReleaseSafetyTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='xgoose-release-test-')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        for file, data in {
            'package.json': {'version': '0.2.8'},
            'apps/chrome/package.json': {'version': '0.2.8'},
            'apps/chrome/static/manifest.json': {'version': '0.2.8', 'manifest_version': 3},
            'package-lock.json': {'version': '0.2.8', 'packages': {
                '': {'version': '0.2.8'}, 'apps/chrome': {'version': '0.2.8'},
                'packages/core': {'version': '0.2.0'}}},
        }.items():
            path = self.root / file
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps(data))
        self.dist = self.root / 'apps/chrome/dist'
        (self.dist / 'skills').mkdir(parents=True)
        shutil.copyfile(self.root / 'apps/chrome/static/manifest.json', self.dist / 'manifest.json')
        for file in ('background.js', 'content.js', 'pageBridge.js', 'popup.html', 'options.html'):
            (self.dist / file).write_text('fixture')
        (self.root / 'apps/chrome/skills').mkdir()
        (self.root / 'apps/chrome/skills/fixture.xgs.js').write_text('authored fixture')
        (self.dist / 'skills/fixture.xgs.js').write_text('built fixture')
        (self.dist / 'skills/fixture.source.xgs.js').write_text('authored fixture')
        (self.dist / 'skills/registry.json').write_text('[{"name":"fixture","filePath":"skills/fixture.xgs.js","sourcePath":"skills/fixture.source.xgs.js"}]')
        (self.dist / 'content.js.map').write_text('excluded debug source')
        subprocess.run(['git', 'init', '-q', self.root], check=True)
        subprocess.run(['git', '-c', 'user.name=Release Test', '-c', 'user.email=test@example.invalid',
                        'commit', '-q', '--allow-empty', '-m', 'fixture'], cwd=self.root, check=True)

    def test_zip_is_reproducible_and_has_installable_root(self):
        a = release.build_archive(self.root, self.root / 'out-a')
        os.utime(self.dist / 'content.js', (100, 100))
        b = release.build_archive(self.root, self.root / 'out-b')
        self.assertEqual(a['sha256'], b['sha256'])
        with zipfile.ZipFile(self.root / 'out-a' / a['archive']) as z:
            self.assertIsNone(z.testzip())
            self.assertIn('manifest.json', z.namelist())
            self.assertNotIn('content.js.map', z.namelist())
            self.assertEqual(json.loads(z.read('manifest.json'))['version'], '0.2.8')

    def test_existing_release_archive_cannot_be_replaced(self):
        output = self.root / 'out'
        before = release.build_archive(self.root, output)
        archive = (output / before['archive']).read_bytes()
        (self.dist / 'content.js').write_text('different product code')
        with self.assertRaisesRegex(ValueError, 'replace'):
            release.build_archive(self.root, output)
        self.assertEqual((output / before['archive']).read_bytes(), archive)

    def test_manifest_locales_must_be_built_and_resolve_messages(self):
        manifest = {'version': '0.2.8', 'manifest_version': 3, 'default_locale': 'en',
                    'name': '__MSG_extensionName__', 'description': '__MSG_extensionDescription__'}
        for path in (self.root / 'apps/chrome/static/manifest.json', self.dist / 'manifest.json'):
            path.write_text(json.dumps(manifest))
        messages = {'extensionName': {'message': 'xgoose'},
                    'extensionDescription': {'message': 'Website AI assistant'}}
        for locale in ('en', 'zh_CN'):
            path = self.root / f'apps/chrome/static/_locales/{locale}/messages.json'
            path.parent.mkdir(parents=True)
            path.write_text(json.dumps(messages))
        with self.assertRaisesRegex(ValueError, 'Missing or stale built locale'):
            release.build_archive(self.root, self.root / 'out')
        shutil.copytree(self.root / 'apps/chrome/static/_locales', self.dist / '_locales')
        result = release.build_archive(self.root, self.root / 'out')
        with zipfile.ZipFile(self.root / 'out' / result['archive']) as z:
            self.assertIn('_locales/zh_CN/messages.json', z.namelist())
            self.assertEqual(json.loads(z.read('_locales/en/messages.json')), messages)
        for base in (self.root / 'apps/chrome/static', self.dist):
            (base / '_locales/zh_CN/messages.json').write_text('{"extensionName":{"message":"xgoose"}}')
        with self.assertRaisesRegex(ValueError, 'Missing manifest message'):
            release.build_archive(self.root, self.root / 'invalid')

    def test_source_and_lockfile_version_mismatch_fail(self):
        path = self.root / 'package-lock.json'
        doc = json.loads(path.read_text())
        doc['packages']['apps/chrome']['version'] = '0.2.7'
        path.write_text(json.dumps(doc))
        with self.assertRaisesRegex(ValueError, 'Lockfile'):
            release.release_version(self.root)

    def test_stale_build_is_rejected(self):
        (self.dist / 'manifest.json').write_text('{"version":"0.2.7"}')
        with self.assertRaisesRegex(ValueError, 'Built manifest'):
            release.build_archive(self.root, self.root / 'out')

    def test_missing_bundle_and_empty_skills_fail(self):
        (self.dist / 'background.js').unlink()
        with self.assertRaisesRegex(ValueError, 'Missing built'):
            release.build_archive(self.root, self.root / 'out')
        (self.dist / 'background.js').write_text('fixture')
        (self.dist / 'skills/registry.json').write_text('[]')
        with self.assertRaisesRegex(ValueError, 'registry does not match'):
            release.build_archive(self.root, self.root / 'out')

    def test_version_command_updates_only_release_packages(self):
        (self.root / 'scripts').mkdir()
        shutil.copyfile(SOURCE / 'scripts/set-version.mjs', self.root / 'scripts/set-version.mjs')
        sync_script = self.root / 'scripts/sync-builtin-skills.py'
        sync_script.write_text('from pathlib import Path\nimport sys\nassert sys.argv[1] == "--upstream"\nPath("synced").touch()\n')
        subprocess.run(['node', 'scripts/set-version.mjs', '0.2.9'], cwd=self.root, check=True, capture_output=True)
        self.assertTrue((self.root / 'synced').is_file())
        self.assertEqual(release.release_version(self.root), '0.2.9')
        lock = json.loads((self.root / 'package-lock.json').read_text())
        self.assertEqual(lock['packages']['packages/core']['version'], '0.2.0')
        for version in ('0.0.0', '01.2.3', '1.2.65536', '1.2.3-beta', 'not-a-version'):
            result = subprocess.run(['node', 'scripts/set-version.mjs', version], cwd=self.root, capture_output=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(release.release_version(self.root), '0.2.9')
        sync_script.write_text('raise SystemExit(1)\n')
        result = subprocess.run(['node', 'scripts/set-version.mjs', '0.2.10'], cwd=self.root, capture_output=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(release.release_version(self.root), '0.2.9')


class BundledSkillsReleaseTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix='xgoose-skill-release-test-')
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.skill_path = self.root / 'fixture.xgs.js'
        self.source = b'''// ==XGooseSkill==
// @name fixture
// @namespace fixture
// @version 1.0.0
// ==/XGooseSkill==
export default {};
'''
        self.skill_path.write_bytes(self.source)
        self.skills = {'fixture': (self.skill_path, self.source, sync_skills.metadata(self.source))}

    def test_catalogue_versions_follow_semver_precedence(self):
        versions = ['0.9.0', '1.0.0-beta.2', '1.0.0-beta.10', '1.0.0', '1.0.1']
        self.assertEqual(sorted(reversed(versions), key=sync_skills.version_key), versions)
        self.assertEqual(sync_skills.version_key('1.0.0+build.1'), sync_skills.version_key('1.0.0+build.2'))

    def test_archive_requires_exact_bundled_source(self):
        bundle = b'fixture bundle'
        entry = {
            **sync_skills.metadata(self.source),
            'filePath': 'skills/fixture.xgs.js',
            'sourcePath': 'skills/fixture.source.xgs.js',
            'sourceSha': hashlib.sha256(self.source).hexdigest(),
            'sha': hashlib.sha256(bundle).hexdigest(),
        }
        archive = self.root / 'release.zip'

        def package(source):
            with zipfile.ZipFile(archive, 'w') as zipped:
                zipped.writestr('skills/registry.json', json.dumps([entry]))
                zipped.writestr(entry['sourcePath'], source)
                zipped.writestr(entry['filePath'], bundle)

        package(self.source)
        sync_skills.check_archive(archive, self.skills)
        package(self.source + b'// Different source with the same version\n')
        with self.assertRaisesRegex(ValueError, 'Stale or inconsistent built-in skill.*fixture'):
            sync_skills.check_archive(archive, self.skills)

    def test_upstream_rejects_different_source_with_the_same_version(self):
        upstream = self.root / 'upstream'
        subprocess.run(['git', 'init', '-q', '-b', 'main', upstream], check=True)
        (upstream / self.skill_path.name).write_bytes(self.source + b'// Different official source\n')
        subprocess.run(['git', 'add', self.skill_path.name], cwd=upstream, check=True)
        subprocess.run(['git', '-c', 'user.name=Release Test', '-c', 'user.email=test@example.invalid',
                        'commit', '-qm', 'fixture'], cwd=upstream, check=True)
        with patch.object(sync_skills, 'UPSTREAM', str(upstream)):
            with self.assertRaisesRegex(ValueError, 'different official source must have a newer version'):
                sync_skills.sync_upstream(upstream, self.root, self.skills, check_only=True)
        self.assertEqual(self.skill_path.read_bytes(), self.source)


if __name__ == '__main__':
    unittest.main()
