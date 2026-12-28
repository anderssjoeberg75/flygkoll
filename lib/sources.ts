import "server-only";
import * as turf from "@turf/turf";
import { latLngToCell, gridDisk } from "h3-js";
import type { Feature, FeatureCollection, Geometry, Polygon, MultiPolygon } from "geojson";
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";

const CONTACT = process.env.FLYGKOLL_CONTACT || "https://github.com/anderssjoeberg75/flygkoll";
const UA = `Flygkoll/0.1 (${CONTACT})`;

/* ---------- LRU Minnescache (#9) ---------- */

class LruCache<T> {
  private max: number;
  private map = new Map<string, { at: number; ttl: number; data: T }>();

  constructor(max = 500) {
    this.max = max;
  }

  get(key: string): T | undefined {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    if (Date.now() - entry.at > entry.ttl) {
      this.map.delete(key);
      return undefined;
    }
    // Uppdatera åtkomstordning
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.data;
  }

  set(key: string, data: T, ttl: number) {
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.max) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey) this.map.delete(oldestKey);
    }
    this.map.set(key, { at: Date.now(), ttl, data });
  }

  keys(): string[] {
    return [...this.map.keys()];
  }

  clear() {
    this.map.clear();
  }
}

const memoryCache = new LruCache<unknown>(500);
/** Separat mindre cache för användarstyrda platssökningar så att de inte kan tränga ut LFV/SMHI (#55). */
const geocodeCache = new LruCache<unknown>(200);

/* ---------- Nominatim rate limiting (max 1 anrop/sekund, #11) ---------- */

let lastNominatimRequestTime = 0;
const nominatimQueue: (() => void)[] = [];
/** Med ~1 anrop/s motsvarar detta högst ~20 s väntan. Fler köade anrop avvisas direkt (#35). */
export const NOMINATIM_MAX_QUEUE = 20;

export class BusyError extends Error {
  constructor() {
    super("Platssökningen är upptagen just nu – försök igen om en stund.");
    this.name = "BusyError";
  }
}
let nominatimTimer: NodeJS.Timeout | null = null;

function processNominatimQueue() {
  if (nominatimQueue.length === 0) {
    nominatimTimer = null;
    return;
  }
  const now = Date.now();
  const waitMs = Math.max(0, 1050 - (now - lastNominatimRequestTime));
  nominatimTimer = setTimeout(() => {
    lastNominatimRequestTime = Date.now();
    const nextFn = nominatimQueue.shift();
    if (nextFn) nextFn();
    processNominatimQueue();
  }, waitMs);
}

function throttleNominatim<T>(fn: () => Promise<T>): Promise<T> {
  if (nominatimQueue.length >= NOMINATIM_MAX_QUEUE) return Promise.reject(new BusyError());
  return new Promise<T>((resolve, reject) => {
    nominatimQueue.push(async () => {
      try {
        const res = await fn();
        resolve(res);
      } catch (err) {
        reject(err);
      }
    });
    if (!nominatimTimer) {
      processNominatimQueue();
    }
  });
}

/* ---------- fetch helpers ---------- */

type BodyKind = "json" | "text";

/**
 * Hämtar och läser svarskroppen. Timeouten gäller hela vägen tills kroppen är läst – inte bara
 * tills headers har kommit – så att en seg källa inte kan hänga en briefing (#37).
 */
function fetchBody(url: string, kind: "json", ms?: number): Promise<unknown>;
function fetchBody(url: string, kind: "text", ms?: number): Promise<string>;
function fetchBody(url: string, kind: BodyKind, ms = 15000): Promise<unknown> {
  if (url.includes("nominatim.openstreetmap.org")) {
    return throttleNominatim(() => doFetchBody(url, kind, ms, 1));
  }
  return doFetchBody(url, kind, ms, 1);
}

async function doFetchBody(url: string, kind: BodyKind, ms: number, retries: number): Promise<unknown> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { "User-Agent": UA }, cache: "no-store" });
    if (res.status >= 500 && retries > 0) {
      await res.body?.cancel().catch(() => {});
      return doFetchBody(url, kind, ms, retries - 1);
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`HTTP ${res.status} från ${new URL(url).host}`);
    }
    return kind === "json" ? await res.json() : await res.text();
  } catch (e) {
    const aborted = ctrl.signal.aborted || (e instanceof Error && e.name === "AbortError");
    // nätverksfel (inte timeout, HTTP-fel eller trasig JSON) – försök en gång till
    if (retries > 0 && !aborted && !(e instanceof Error && e.message.startsWith("HTTP")) && !(e instanceof SyntaxError)) {
      return doFetchBody(url, kind, ms, retries - 1);
    }
    if (aborted) throw new Error(`Timeout från ${new URL(url).host}`);
    throw e;
  } finally {
    clearTimeout(t);
  }
}

/** Diskcache för långsamma, sällan ändrade datamängder (Naturvårdsverket). */
const DISK_DIR = path.join(process.cwd(), "data", "cache");
const inflight = new Map<string, Promise<unknown>>();

async function diskCached<T>(key: string, ttlMs: number, fetcher: () => Promise<T>): Promise<T> {
  const file = path.join(DISK_DIR, crypto.createHash("sha1").update(key).digest("hex") + ".json");
  try {
    const st = await fs.stat(file);
    if (Date.now() - st.mtimeMs < ttlMs) return JSON.parse(await fs.readFile(file, "utf8")) as T;
  } catch {
    /* ingen cache */
  }
  if (!inflight.has(key)) {
    const p = (async () => {
      const data = await fetcher();
      await fs.mkdir(DISK_DIR, { recursive: true });
      await fs.writeFile(file, JSON.stringify(data));
      return data;
    })().finally(() => inflight.delete(key));
    inflight.set(key, p);
  }
  return inflight.get(key) as Promise<T>;
}

/** Låter en långsam hämtning fortsätta i bakgrunden men ger upp väntan efter ms. Rensar alltid sin timer (#56). */
export function within<T>(p: Promise<T>, ms: number, msg: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p,
    new Promise<T>((_, rej) => {
      timer = setTimeout(() => rej(new Error(msg)), ms);
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

async function cachedJson<T>(url: string, ttlMs: number, timeoutMs = 15000, cache: LruCache<unknown> = memoryCache): Promise<T> {
  const hit = cache.get(url);
  if (hit !== undefined) return hit as T;
  const data = (await fetchBody(url, "json", timeoutMs)) as T;
  cache.set(url, data, ttlMs);
  return data;
}

async function cachedText(url: string, ttlMs: number): Promise<string> {
  const hit = memoryCache.get(url);
  if (hit !== undefined) return hit as string;
  const data = await fetchBody(url, "text", 30000);
  memoryCache.set(url, data, ttlMs);
  return data;
}

const HOUR = 3600e3;

/* ---------- LFV DAIM (öppen WFS, samma som Drönarkartan) ---------- */

const LFV_WFS = "https://daim.lfv.se/geoserver/wfs";

export async function lfvLayer(typename: string, cql?: string, ttl = 6 * HOUR): Promise<FeatureCollection> {
  const p = new URLSearchParams({
    service: "WFS",
    version: "1.1.0",
    request: "GetFeature",
    typename,
    outputFormat: "application/json",
    srsName: "EPSG:4326",
  });
  if (cql) p.set("CQL_FILTER", cql);
  return cachedJson<FeatureCollection>(`${LFV_WFS}?${p}`, ttl);
}

/** NOTAM-koordinat "5641N01617E" → [lon, lat] */
export function parseNotamCoord(s: string | null | undefined): [number, number] | null {
  if (!s) return null;
  const m = s.match(/^(\d{2})(\d{2})(\d{2})?([NS])(\d{3})(\d{2})(\d{2})?([EW])$/);
  if (!m) return null;
  let lat = +m[1] + +m[2] / 60 + (m[3] ? +m[3] / 3600 : 0);
  let lon = +m[5] + +m[6] / 60 + (m[7] ? +m[7] / 3600 : 0);
  if (m[4] === "S") lat = -lat;
  if (m[8] === "W") lon = -lon;
  return [lon, lat];
}

/* ---------- Geografiska UAS-zoner (ED-318, Drönarkartan) ---------- */

type Ed318Feature = {
  type: "Feature";
  geometry: (Geometry & { extent?: { subType: string; radius: number }; layer?: { upper: number; upperReference: string; lower: number; lowerReference: string; uom: string } }) | null;
  properties: {
    identifier: string;
    name?: { text: string; lang: string }[];
    type?: string;
    restrictionConditions?: string;
    reason?: string[];
    message?: { text: string; lang: string }[];
    [k: string]: unknown;
  };
};

let cachedUasZones: { at: number; data: FeatureCollection } | null = null;

export async function uasZones(ttl = 6 * HOUR): Promise<FeatureCollection> {
  if (cachedUasZones && Date.now() - cachedUasZones.at < ttl) {
    return cachedUasZones.data;
  }
  // hämta direkt med fetchBody så rå-JSON inte dubbellagras i memoryCache (#55)
  const raw = (await fetchBody("https://daim.lfv.se/echarts/dronechart/data/uas_zones_ED318.json", "json")) as { features: Ed318Feature[] };
  const features: Feature[] = [];
  for (const f of raw.features || []) {
    const g = f.geometry;
    if (!g) continue;
    const sv = (arr?: { text: string; lang: string }[]) => arr?.find((x) => x.lang.startsWith("sv"))?.text ?? arr?.[0]?.text ?? "";
    const props = {
      id: f.properties.identifier,
      name: sv(f.properties.name),
      zoneType: f.properties.type ?? "",
      message: sv(f.properties.message),
      reason: (f.properties.reason || []).join(", "),
      upper: g.layer ? `${g.layer.upper} ${g.layer.uom} ${g.layer.upperReference}` : "",
      lower: g.layer ? `${g.layer.lower} ${g.layer.uom} ${g.layer.lowerReference}` : "",
    };
    let geom: Geometry | null = null;
    if (g.type === "Point" && g.extent?.subType === "Circle") {
      geom = turf.circle(g.coordinates as [number, number], g.extent.radius / 1000, { steps: 48, units: "kilometers" }).geometry;
    } else if (g.type === "Polygon" || g.type === "MultiPolygon") {
      geom = { type: g.type, coordinates: (g as Polygon).coordinates } as Geometry;
    }
    if (geom) features.push({ type: "Feature", geometry: geom, properties: props });
  }
  const result: FeatureCollection = { type: "FeatureCollection", features };
  cachedUasZones = { at: Date.now(), data: result };
  return result;
}

/* ---------- SMHI ---------- */

export type SmhiPoint = {
  time: string;
  data: Record<string, number>;
};

export async function smhiForecast(lat: number, lon: number): Promise<SmhiPoint[]> {
  const url = `https://opendata-download-metfcst.smhi.se/api/category/snow1g/version/1/geotype/point/lon/${lon.toFixed(4)}/lat/${lat.toFixed(4)}/data.json`;
  const j = await cachedJson<{ timeSeries: SmhiPoint[] }>(url, HOUR / 2);
  return j.timeSeries;
}

type SmhiWarning = {
  id: number;
  event: { sv: string; en: string; code: string };
  warningAreas: {
    id: number;
    approximateStart?: string;
    approximateEnd?: string;
    areaName: { sv: string };
    warningLevel: { sv: string; code: string };
    eventDescription: { sv: string };
    descriptions?: { title: { sv: string }; text: { sv: string } }[];
    area?: Feature | FeatureCollection;
  }[];
};

/**
 * Endast varningar som påverkar drönarflygning (vind, nederbörd, åska, is,
 * sikt, extrem temperatur). Hydrologiska varningar (vattenbrist, höga flöden,
 * vattenstånd), brandrisk m.m. filtreras bort.
 */
const DRONE_RELEVANT = /vind|storm|kuling|orkan|by(ar|ig)|tromb|tornado|åska|regn|skyfall|nederbörd|snö|hagel|is(bildning|beläggning|ing)|underkyl|halka|dimma|sikt|kyla|låga temperatur|höga temperatur|värme/i;
const DRONE_IRRELEVANT = /vattenbrist|grundvatten|vattendrag|flöde|översvämning|vattenstånd|havsnivå|brand|torka|lavin|issituation|isläge/i;

export function isDroneRelevantWarning(text: string) {
  return !DRONE_IRRELEVANT.test(text) && DRONE_RELEVANT.test(text);
}

export async function smhiWarnings(lat: number, lon: number, from: Date, to: Date) {
  const all = await cachedJson<SmhiWarning[]>("https://opendata-download-warnings.smhi.se/ibww/api/version/1/warning.json", HOUR / 4);
  const pt = turf.point([lon, lat]);
  const out: { event: string; level: string; levelCode: string; area: string; start?: string; end?: string; description: string; details: { title: string; text: string }[] }[] = [];
  for (const w of all) {
    for (const a of w.warningAreas) {
      const start = a.approximateStart ? new Date(a.approximateStart) : null;
      const end = a.approximateEnd ? new Date(a.approximateEnd) : null;
      if (start && start > to) continue;
      if (end && end < from) continue;
      let inside = false;
      const area = a.area;
      try {
        const feats = area ? ((area as FeatureCollection).features ?? [area as Feature]) : [];
        inside = feats.some((f) => f.geometry && (f.geometry.type === "Polygon" || f.geometry.type === "MultiPolygon") && turf.booleanPointInPolygon(pt, f as Feature<Polygon | MultiPolygon>));
      } catch {
        inside = false;
      }
      if (!inside) continue;
      if (!isDroneRelevantWarning(`${w.event.sv} ${a.eventDescription.sv}`)) continue;
      out.push({
        event: w.event.sv,
        level: a.warningLevel.sv,
        levelCode: a.warningLevel.code,
        area: a.areaName.sv,
        start: a.approximateStart,
        end: a.approximateEnd,
        description: a.eventDescription.sv,
        details: (a.descriptions || []).map((d) => ({ title: d.title.sv, text: d.text.sv })),
      });
    }
  }
  return out;
}

/* ---------- Open-Meteo vindprofil (10/80/120 m) ---------- */

export async function windProfile(lat: number, lon: number) {
  const p = new URLSearchParams({
    latitude: lat.toFixed(4),
    longitude: lon.toFixed(4),
    hourly: "wind_speed_10m,wind_speed_80m,wind_speed_120m,wind_direction_10m,wind_direction_120m,wind_gusts_10m",
    wind_speed_unit: "ms",
    timezone: "UTC",
    forecast_days: "8",
  });
  const j = await cachedJson<{ hourly: Record<string, (number | string)[]> }>(`https://api.open-meteo.com/v1/forecast?${p}`, HOUR / 2);
  const h = j.hourly;
  return (h.time as string[]).map((t, i) => ({
    time: t + ":00Z",
    w10: h.wind_speed_10m[i] as number,
    w80: h.wind_speed_80m[i] as number,
    w120: h.wind_speed_120m[i] as number,
    d10: h.wind_direction_10m[i] as number,
    d120: h.wind_direction_120m[i] as number,
    gust: h.wind_gusts_10m[i] as number,
  }));
}

/* ---------- Naturvårdsverket ---------- */

export type WfsFeatureCollection = FeatureCollection & {
  numberMatched?: number | string;
  numberReturned?: number;
};

/**
 * Hämtar samtliga sidor från en WFS 2.0.0-tjänst med startIndex och kastar fel om svaret
 * trunkeras så att ofullständiga naturskyddsdata aldrig cachas eller ger falskt OK (#51).
 */
export async function fetchWfsAllPages(
  fetchPage: (startIndex: number) => Promise<WfsFeatureCollection>,
  pageSize = 500,
  maxPages = 10
): Promise<FeatureCollection> {
  const all: Feature[] = [];
  let startIndex = 0;
  for (let pageIdx = 0; pageIdx < maxPages; pageIdx++) {
    const page = await fetchPage(startIndex);
    const feats = Array.isArray(page.features) ? page.features : [];
    all.push(...feats);
    const matched = typeof page.numberMatched === "number" && Number.isFinite(page.numberMatched) ? page.numberMatched : null;
    if (matched !== null) {
      if (all.length >= matched) return { type: "FeatureCollection", features: all };
      if (feats.length === 0) throw new Error(`Trunkerad WFS-respons: fick ${all.length} av ${matched} objekt.`);
    } else if (feats.length < pageSize) {
      return { type: "FeatureCollection", features: all };
    }
    startIndex += feats.length;
  }
  throw new Error(`Trunkerad WFS-respons: fler än ${all.length} objekt över ${maxPages} sidor.`);
}

async function nvWfs(service: "naturvardsregistret" | "n2000", typeName: string, bbox: [number, number, number, number]) {
  // fäst bbox mot ett 0,2°-rutnät så att cachen återanvänds mellan närliggande briefingar
  const g = 0.2;
  const minLon = Math.floor(bbox[0] / g) * g, minLat = Math.floor(bbox[1] / g) * g;
  const maxLon = Math.ceil(bbox[2] / g) * g, maxLat = Math.ceil(bbox[3] / g) * g;
  const pageSize = 500;
  const bboxParam = `${minLat.toFixed(2)},${minLon.toFixed(2)},${maxLat.toFixed(2)},${maxLon.toFixed(2)},urn:ogc:def:crs:EPSG::4326`;
  const key = `v2|${service}|${typeName}|${minLon.toFixed(2)},${minLat.toFixed(2)},${maxLon.toFixed(2)},${maxLat.toFixed(2)}`;
  return diskCached<FeatureCollection>(key, 7 * 24 * HOUR, () =>
    fetchWfsAllPages(async (startIndex) => {
      const p = new URLSearchParams({
        service: "WFS",
        version: "2.0.0",
        request: "GetFeature",
        typeNames: typeName,
        outputFormat: "GEOJSON",
        srsName: "EPSG:4326",
        count: String(pageSize),
        startIndex: String(startIndex),
        bbox: bboxParam,
      });
      const url = `https://geodata.naturvardsverket.se/${service}/wfs?${p}`;
      return (await fetchBody(url, "json", 120000)) as WfsFeatureCollection;
    }, pageSize)
  );
}

export async function protectedAreas(bbox: [number, number, number, number]) {
  const fc = await nvWfs("naturvardsregistret", "Naturvardsregistret_WFS:SkyddadeOmraden", bbox);
  return fc.features.map((f) => ({
    ...f,
    properties: {
      ...f.properties,
      name: f.properties?.NAMN,
      kind: f.properties?.SKYDDSTYP,
      authority: f.properties?.FORVALTARE,
      nvrid: f.properties?.NVRID,
      status: f.properties?.BESLUTSSTATUS,
      county: f.properties?.LAN,
      municipality: f.properties?.KOMMUN,
      decisionAuthority: f.properties?.BESLUTSMYNDIGHET,
      iucn: f.properties?.IUCNKATEGORI,
    },
  })) as Feature[];
}

export async function natura2000(bbox: [number, number, number, number]) {
  const fc = await nvWfs("n2000", "N2000_WFS:N2000", bbox);
  return fc.features.map((f) => ({
    ...f,
    properties: { name: f.properties?.OMRADESNAMN, kind: `Natura 2000 (${f.properties?.OMRADESTYP})`, code: f.properties?.OMRADESKOD },
  })) as Feature[];
}

/* ---------- Kp-index (NOAA SWPC 3-dygnsprognos) ---------- */

export async function kpForecast(from: Date, to?: Date) {
  const j = await cachedJson<{ time_tag: string; kp: number; observed: string }[] | (string | number)[][]>(
    "https://services.swpc.noaa.gov/products/noaa-planetary-k-index-forecast.json",
    HOUR
  );
  const rows = (Array.isArray(j[0]) ? (j as (string | number)[][]).slice(1).map((r) => ({ time_tag: String(r[0]), kp: Number(r[1]), observed: String(r[2]) })) : (j as { time_tag: string; kp: number; observed: string }[]));
  const tStart = from.getTime();
  const tEnd = to ? to.getTime() : tStart + 3600e3;
  let maxKp: (typeof rows)[number] | null = null;
  for (const r of rows) {
    const rt = new Date(r.time_tag.endsWith("Z") ? r.time_tag : r.time_tag.replace(" ", "T") + "Z").getTime();
    if (rt + 3 * HOUR > tStart && rt <= tEnd) {
      if (!maxKp || r.kp > maxKp.kp) {
        maxKp = r;
      }
    }
  }
  return maxKp ? { kp: maxKp.kp, kind: maxKp.observed } : null;
}

/* ---------- GPS-störning (GPSJam, ADS-B-baserad, H3 res 4) ---------- */

type ParsedGpsJam = Map<string, { good: number; bad: number }>;
/** Behåller bara senaste dygnets tolkade världskarta för att undvika obegränsad minnestillväxt (#48). */
let parsedGpsJam: { date: string; map: ParsedGpsJam } | null = null;

export async function gpsInterference(lat: number, lon: number) {
  const manifest = await cachedText("https://gpsjam.org/data/manifest.csv", 6 * HOUR);
  const dates = manifest.trim().split("\n").slice(1).map((l) => l.split(",")[0]).filter(Boolean).sort();
  const last = dates[dates.length - 1];
  if (!last) throw new Error("Tom manifest");

  let parsed = parsedGpsJam?.date === last ? parsedGpsJam.map : undefined;
  if (!parsed) {
    // hämta rå CSV utan att lägga flera MB text i memoryCache (#48, #55)
    const csv = await fetchBody(`https://gpsjam.org/data/${last}-h3_4.csv`, "text", 30000);
    parsed = new Map<string, { good: number; bad: number }>();
    for (const line of csv.split("\n")) {
      const parts = line.split(",");
      if (parts.length >= 3 && parts[0]) {
        parsed.set(parts[0], { good: +parts[1] || 0, bad: +parts[2] || 0 });
      }
    }
    parsedGpsJam = { date: last, map: parsed };
  }

  const cell = latLngToCell(lat, lon, 4);
  const near = gridDisk(cell, 1);
  let good = 0, bad = 0, ownPct: number | null = null;
  for (const hex of near) {
    const stats = parsed.get(hex);
    if (!stats) continue;
    good += stats.good;
    bad += stats.bad;
    if (hex === cell) {
      ownPct = (stats.bad / Math.max(1, stats.good + stats.bad)) * 100;
    }
  }
  const pct = (bad / Math.max(1, good + bad)) * 100;
  const level = good + bad < 3 ? "okänd" : pct > 10 ? "hög" : pct >= 2 ? "medel" : "låg";
  return { date: last, pct: Math.round(pct * 10) / 10, ownPct, aircraft: good + bad, level };
}

/* ---------- Geokodning (OSM Nominatim) ---------- */

export async function reverseGeocode(lat: number, lon: number): Promise<string> {
  const rLat = lat.toFixed(3);
  const rLon = lon.toFixed(3);
  const j = await cachedJson<{ address?: Record<string, string>; display_name?: string }>(
    `https://nominatim.openstreetmap.org/reverse?format=json&lat=${rLat}&lon=${rLon}&zoom=12&accept-language=sv`,
    24 * HOUR,
    15000,
    geocodeCache
  );
  const a = j.address || {};
  return a.city || a.town || a.village || a.municipality || a.county || j.display_name?.split(",")[0] || `${rLat}, ${rLon}`;
}

export async function searchPlace(q: string) {
  const p = new URLSearchParams({ q, format: "json", countrycodes: "se", limit: "6", "accept-language": "sv" });
  return cachedJson<{ display_name: string; lat: string; lon: string }[]>(
    `https://nominatim.openstreetmap.org/search?${p}`,
    24 * HOUR,
    15000,
    geocodeCache
  );
}

/** Hjälpare för enhetstester av cache-isolering och storleksgränser (#48, #55). */
export const _testCaches = {
  memoryKeys: () => memoryCache.keys(),
  geocodeKeys: () => geocodeCache.keys(),
  gpsJamSize: () => (parsedGpsJam ? 1 : 0),
  clearMemory: () => memoryCache.clear(),
  clear: () => {
    memoryCache.clear();
    geocodeCache.clear();
    parsedGpsJam = null;
    cachedUasZones = null;
  },
};
