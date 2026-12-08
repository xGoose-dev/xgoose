// ==XGooseSkill==
// @name         matrix-airfare-search
// @namespace    matrixAirfareSearch
// @version      0.1.0
// @description  Search cash fares and lowest-fare calendars in ITA Matrix, with multi-city and open-jaw routes, per-leg routing codes, fare basis and booking classes.
// @match        https://oldmatrix.itasoftware.com/*
// @match        https://matrix.itasoftware.com/*
// @connect      content-alkalimatrix-pa.googleapis.com
// @connect      www.gstatic.com
// @primary      searchFlights
// @keyword      ITA Matrix
// @keyword      Matrix Airfare Search
// @keyword      oldmatrix
// @keyword      机票
// @keyword      fare basis
// @homepage     https://oldmatrix.itasoftware.com/
// @author       xgoose
// ==/XGooseSkill==

import { defineSkill, fn } from "@xgoose/skill";
import { z } from "zod";

const API = "https://content-alkalimatrix-pa.googleapis.com";
const BUNDLE = "https://www.gstatic.com/alkali/";
const DAY = 86_400_000;
const searches = new Map();
let requestQueue = Promise.resolve();
let nextRequestAt = 0;
let retryAt = 0;

const iataCode = z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/);
const airportCodes = z.union([iataCode, z.array(iataCode).min(1)]);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString().slice(0, 10) === value;
}, "Use a valid calendar date in YYYY-MM-DD format.");
const time = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const timeRange = z.object({ min: time, max: time }).strict()
  .refine(({ min, max }) => min <= max, "Split a time window that crosses midnight into two ranges.");

const route = z.object({
  origin: airportCodes.describe("One IATA airport or metro code, or an array of alternative codes."),
  destination: airportCodes,
  routingCodes: z.string().trim().min(1).optional().describe('Matrix routing field, e.g. "UA ORD UA".'),
  extensionCodes: z.string().trim().min(1).optional().describe('Matrix extension field, e.g. "MAXCONNECT 3:00; -OVERNIGHTS".'),
  timeRanges: z.array(timeRange).min(1).optional().describe("Airport-local preferred times for the date type."),
}).strict();

const leg = route.extend({
  date,
  dateType: z.enum(["departure", "arrival"]).default("departure"),
  daysBefore: z.number().int().min(0).max(2).default(0),
  daysAfter: z.number().int().min(0).max(2).default(0),
});

const count = z.number().int().min(0).max(9);
const passengerCounts = z.object({
  adults: count.default(1),
  seniors: count.default(0),
  youth: count.default(0),
  children: count.default(0),
  infantsInSeat: count.default(0),
  infantsInLap: count.default(0),
}).strict().refine((values) => {
  const total = Object.values(values).reduce((sum, value) => sum + value, 0);
  return total >= 1 && total <= 9;
}, "Use one to nine passengers.");

const searchOptions = {
  cabin: z.enum(["COACH", "PREMIUM-COACH", "BUSINESS", "FIRST"]).default("COACH"),
  passengers: passengerCounts.default({}),
  currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/).optional(),
  salesCity: iataCode.optional().describe("Matrix point of sale as an IATA city or airport code."),
  maxStops: z.number().int().min(0).max(4).optional().describe("Absolute stops per leg. 0 means nonstop."),
  extraStops: z.number().int().min(0).max(4).default(1).describe("Additional stops relative to the shortest routing."),
  allowAirportChanges: z.boolean().default(true),
};

const returnCalendar = route.omit({ origin: true, destination: true }).extend({
  minNights: z.number().int().min(0).max(30),
  maxNights: z.number().int().min(0).max(30),
}).refine(({ minNights, maxNights }) => minNights <= maxNights, "maxNights must be at least minNights.");

const calendarInput = z.object({
  ...searchOptions,
  outbound: route,
  returnTrip: returnCalendar.optional().describe("Nights at destination and optional routing codes for the return leg. Omit for one-way fares."),
  startDate: date,
  endDate: date,
}).strict().refine(({ startDate, endDate }) => {
  const days = (Date.parse(endDate) - Date.parse(startDate)) / DAY;
  return days >= 0 && days <= 31;
}, "Use an inclusive date range of one to 32 days.");

function operation(summary, input, handler) {
  return fn({ summary, input, handler: (args) => handler(input.parse(args ?? {})) });
}

function matrixSource() {
  return new URL("/search", location.origin).href;
}

async function browserKey() {
  for (const entry of performance.getEntriesByType("resource")) {
    if (entry.name.startsWith(`${API}/v1/`)) {
      const key = new URL(entry.name).searchParams.get("key");
      if (key) return key;
    }
  }
  const script = [...document.scripts].find(({ src }) => src.startsWith(BUNDLE));
  if (!script) throw new Error("Matrix's application is still loading. Open its search page and try again.");
  const response = await fetch(script.src, { cache: "force-cache", signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`Matrix's application script returned HTTP ${response.status}.`);
  const key = (await response.text()).match(/\.matrix\s*=\s*"(AIza[\w-]{35})"/)?.[1];
  if (!key) throw new Error("Matrix's web application configuration changed. Reload its search page.");
  return key;
}

function rateLimited(response) {
  const now = Date.now();
  const value = response.headers.get("Retry-After");
  const until = value && /^\d+$/.test(value) ? now + Number(value) * 1000 : Date.parse(value);
  retryAt = Math.max(now + 1000, Number.isFinite(until) ? until : now + 60_000);
  return { status: "rate_limited", retryAt: new Date(retryAt).toISOString(), sourceUrl: matrixSource() };
}

function matrixRequest(path, body) {
  const task = requestQueue.then(async () => {
    if (retryAt > Date.now()) {
      return { status: "rate_limited", retryAt: new Date(retryAt).toISOString(), sourceUrl: matrixSource() };
    }
    const url = new URL(path, API);
    url.searchParams.set("key", await browserKey());
    const options = { credentials: "same-origin", signal: AbortSignal.timeout(75_000) };
    if (body) {
      url.searchParams.set("alt", "json");
      options.method = "POST";
      options.headers = { "Content-Type": "application/json" };
      options.body = JSON.stringify(body);
    }
    const wait = nextRequestAt - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    nextRequestAt = Date.now() + 750;
    const response = await fetch(url, options);
    if (response.status === 429) return rateLimited(response);
    if (!response.headers.get("content-type")?.includes("application/json")) {
      throw new Error(`Matrix ${url.pathname} returned a non-JSON response (HTTP ${response.status}).`);
    }
    const data = await response.json();
    if (data.error?.code === 429 || data.error?.status === "RESOURCE_EXHAUSTED") return rateLimited(response);
    if (!response.ok || data.error) {
      throw new Error(`Matrix ${url.pathname} returned ${data.error?.message ?? `HTTP ${response.status}`}`);
    }
    return data;
  });
  requestQueue = task.then(() => {}, () => {});
  return task;
}

function wireRoute(routeInput, maxStops) {
  const { origin, destination, routingCodes, extensionCodes, timeRanges } = routeInput;
  const stops = maxStops === undefined ? undefined : `MAXSTOPS ${maxStops}`;
  return {
    origins: [origin].flat(),
    destinations: [destination].flat(),
    routeLanguage: routingCodes,
    commandLine: [extensionCodes?.replace(/;\s*$/, ""), stops].filter(Boolean).join("; ") || undefined,
    timeRanges,
  };
}

function wireInputs(options, slices) {
  return {
    pax: Object.fromEntries(Object.entries(options.passengers).filter(([, count]) => count > 0)),
    cabin: options.cabin,
    slices,
    currency: options.currency,
    salesCity: options.salesCity,
    maxLegsRelativeToMin: options.extraStops,
    changeOfAirport: options.allowAirportChanges,
    checkAvailability: true,
    firstDayOfWeek: "SUNDAY",
    sliceIndex: 0,
    sorts: "default",
    filter: {},
  };
}

function money(value) {
  const match = typeof value === "string" && value.match(/^([A-Z]{3})\s*(\d+(?:\.\d+)?)$/);
  return { displayTotal: value ?? null, price: match ? Number(match[2]) : null, currency: match ? match[1] : null };
}

function summarizeTrip(solution) {
  return {
    ...money(solution.displayTotal),
    slices: solution.itinerary.slices.map((slice) => ({
      origin: slice.origin.code,
      destination: slice.destination.code,
      departure: slice.departure,
      arrival: slice.arrival,
      durationMinutes: slice.duration,
      flights: slice.flights,
      cabins: slice.cabins,
    })),
    passengerCount: solution.passengerCount,
  };
}

async function searchFlights(args) {
  const slices = args.legs.map((item) => ({
    ...wireRoute(item, args.maxStops),
    date: item.date,
    dateModifier: { minus: item.daysBefore, plus: item.daysAfter },
    isArrivalDate: item.dateType === "arrival",
  }));
  const inputs = { ...wireInputs(args, slices), page: { current: 1, size: 50 } };
  const data = await matrixRequest("/v1/search", {
    inputs, name: "specificDatesSlice", summarizerSet: "wholeTrip", summarizers: ["solutionList"],
  });
  if (data.status === "rate_limited") return data;
  const solutions = data.solutionList?.solutions ?? (data.solutionCount === 0 ? [] : null);
  if (!Array.isArray(solutions)) throw new Error("Matrix returned an unrecognized list of fares.");
  const priceCurrencies = new Set(solutions.map((item) => money(item.displayTotal).currency));
  if (priceCurrencies.size === 1 && !priceCurrencies.has(null)) {
    solutions.sort((a, b) => money(a.displayTotal).price - money(b.displayTotal).price);
  }
  const shown = solutions.slice(0, args.limit);
  const searchId = shown.length && data.session && data.solutionSet ? crypto.randomUUID() : null;
  if (searchId) {
    searches.set(searchId, { inputs, session: data.session, solutionSet: data.solutionSet, results: shown });
    if (searches.size > 8) searches.delete(searches.keys().next().value);
  }
  return {
    status: shown.length ? "ok" : "no_results",
    searchId,
    sourceUrl: matrixSource(),
    pricedAt: new Date().toISOString(),
    totalResults: data.solutionCount ?? solutions.length,
    evaluatedResults: solutions.length,
    itineraries: shown.map((item, index) => ({ rank: index + 1, ...summarizeTrip(item) })),
  };
}

async function searchCalendar(args) {
  const { outbound, returnTrip, startDate, endDate } = args;
  const slices = [wireRoute(outbound, args.maxStops)];
  const inputs = { ...wireInputs(args, slices), startDate, endDate, page: { size: 25 } };
  if (returnTrip) {
    slices.push(wireRoute({ ...returnTrip, origin: outbound.destination, destination: outbound.origin }, args.maxStops));
    inputs.layover = { min: returnTrip.minNights, max: returnTrip.maxNights };
  }
  const data = await matrixRequest("/v1/search", {
    inputs, name: "calendar", summarizerSet: returnTrip ? "calendarRoundTrip" : "calendarOneWay", summarizers: ["calendar"],
  });
  if (data.status === "rate_limited") return data;
  const months = data.calendar?.months ?? (data.solutionCount === 0 ? [] : null);
  if (!Array.isArray(months)) throw new Error("Matrix returned an unrecognized fare calendar.");
  const days = [];
  for (const month of months) {
    const prefix = `${month.year}-${String(month.month).padStart(2, "0")}`;
    for (const week of month.weeks) {
      for (const day of week.days) {
        const departureDate = `${prefix}-${String(day.date).padStart(2, "0")}`;
        if (day.disabled || !day.minPrice || departureDate < startDate || departureDate > endDate) continue;
        const tripNights = day.tripDuration?.options?.find((option) => option.minPrice === day.minPrice)?.tripLength;
        days.push({ departureDate, ...money(day.minPrice), tripNights: returnTrip ? tripNights ?? null : null });
      }
    }
  }
  return {
    status: days.length ? "ok" : "no_results",
    sourceUrl: matrixSource(),
    pricedAt: new Date().toISOString(),
    days,
  };
}

async function itineraryDetails({ searchId, rank }) {
  const search = searches.get(searchId);
  if (!search) return { status: "search_expired", sourceUrl: matrixSource() };
  const { inputs, session, solutionSet, results } = search;
  const itinerary = results[rank - 1];
  if (!itinerary) throw new Error(`Matrix search ${searchId} returned ${results.length} displayed itineraries.`);
  const data = await matrixRequest("/v1/summarize", {
    inputs: { ...inputs, solution: `${solutionSet}/${itinerary.id}` },
    session, solutionSet, summarizerSet: "viewDetails", summarizers: ["bookingDetails"],
  });
  if (data.status === "rate_limited") return data;
  const details = data.bookingDetails;
  if (!details?.itinerary?.slices) throw new Error("Matrix omitted booking details for this itinerary.");
  return {
    status: "ok",
    sourceUrl: matrixSource(),
    ...money(details.displayTotal),
    slices: details.itinerary.slices.map(({ segments }) => ({
      segments: segments.map((segment) => ({
        origin: segment.origin.code,
        destination: segment.destination.code,
        departure: segment.departure,
        arrival: segment.arrival,
        flight: `${segment.carrier.code}${segment.flight.number}`,
        operatingCarrier: segment.operatingCarrier?.code,
        bookingClasses: segment.bookingInfos?.map(({ bookingCode, cabin }) => ({ bookingCode, cabin })),
        aircraft: segment.legs?.map((item) => item.aircraft?.shortName ?? null),
      })),
    })),
    tickets: details.tickets?.map(({ pricings }) => ({
      pricings: pricings.map(({ ext, fares, fareCalculations }) => ({
        passengers: ext?.pax,
        taxes: ext?.taxTotals?.map(({ tax, code, totalDisplayPrice }) => ({
          code, name: tax?.name, amount: totalDisplayPrice,
        })),
        fares: fares?.map(({ code, carrier, originCity, destinationCity, displayAdjustedPrice, bookingInfos }) => ({
          fareBasis: code, carrier, originCity, destinationCity, price: displayAdjustedPrice, bookingInfos,
        })),
        fareConstruction: fareCalculations?.flatMap(({ lines }) => lines),
      })),
    })),
  };
}

async function lookupAirports({ query, limit }) {
  const path = `/v1/locationTypes/CITIES_AND_AIRPORTS/partialNames/${encodeURIComponent(query)}/locations?pageSize=${limit}`;
  const data = await matrixRequest(path);
  if (data.status === "rate_limited") return data;
  const locations = data.locations ?? (Object.keys(data).length === 0 ? [] : null);
  if (!Array.isArray(locations)) throw new Error("Matrix returned an unrecognized airport list.");
  return {
    sourceUrl: matrixSource(),
    locations: locations.map(({ code, displayName, cityCode, type }) => ({ code, displayName, cityCode, type })),
  };
}

export default defineSkill({
  searchFlights: operation(
    "Search ITA Matrix cash fares for one-way, round-trip, multi-city or open-jaw travel. Enter one leg per direction or city pair. Prices cover the whole itinerary for all passengers.",
    z.object({ ...searchOptions, legs: z.array(leg).min(1).max(6), limit: z.number().int().min(1).max(25).default(8) }).strict(),
    searchFlights,
  ),
  searchCalendar: operation(
    "Return the lowest available Matrix quote for each priced departure day, for a one-way or round-trip fare calendar.",
    calendarInput,
    searchCalendar,
  ),
  getItineraryDetails: operation(
    "Retrieve fare construction, fare basis, booking classes, taxes and aircraft for a ranked result from a search in this tab.",
    z.object({ searchId: z.string().uuid(), rank: z.number().int().min(1) }).strict(),
    itineraryDetails,
  ),
  lookupAirports: operation(
    "Resolve airport and metropolitan-area IATA codes through Matrix autocomplete.",
    z.object({ query: z.string().trim().min(2), limit: z.number().int().min(1).max(20).default(8) }).strict(),
    lookupAirports,
  ),
}, {
  instructions: "Open either ITA Matrix host to use its live data. Use lookupAirports when a city or airport is ambiguous. Apply routing and extension codes to each direction where they should take effect. Use getItineraryDetails for fare basis and booking class. A result price is a Matrix cash fare for the requested passenger party and itinerary. Pass timeoutMs: 90000 to skill_call for searchFlights and searchCalendar to allow time for Matrix pricing. Source: https://support.google.com/faqs/faq/1739451?hl=en",
});
