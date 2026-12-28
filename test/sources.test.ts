import "./setup";
import test from "node:test";
import assert from "node:assert/strict";
import type { Feature, FeatureCollection } from "geojson";
import {
  within,
  fetchWfsAllPages,
  gpsInterference,
  uasZones,
  lfvLayer,
  searchPlace,
  _testCaches,
} from "@/lib/sources";

const ptFeature = (id: number): Feature => ({
  type: "Feature",
  geometry: { type: "Point", coordinates: [18.07, 59.33] },
  properties: { id },
});

/* ---------- #56: within() rensar sin timer ---------- */

test("within() rensar sin timer när löftet blir klart i tid (#56)", async () => {
  const origSet = globalThis.setTimeout;
  const origClear = globalThis.clearTimeout;
  const active = new Set<ReturnType<typeof setTimeout>>();

  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const id = origSet((...a: unknown[]) => {
      active.delete(id);
      fn(...a);
    }, ms, ...args);
    active.add(id);
    return id;
  }) as typeof setTimeout;

  globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
    if (id !== undefined) active.delete(id);
    return origClear(id);
  }) as typeof clearTimeout;

  try {
    const val = await within(Promise.resolve("klar"), 60_000, "timeout");
    assert.equal(val, "klar");
    assert.equal(active.size, 0, "Timern från within() ska rensas direkt när löftet löses");

    await assert.rejects(
      () => within(Promise.reject(new Error("fel")), 60_000, "timeout"),
      /fel/
    );
    assert.equal(active.size, 0, "Timern från within() ska rensas även när löftet avvisas");
  } finally {
    for (const id of active) origClear(id);
    globalThis.setTimeout = origSet;
    globalThis.clearTimeout = origClear;
  }
});

/* ---------- #51: WFS sidhämtning och trunkeringskontroll ---------- */

test("fetchWfsAllPages hämtar alla sidor med startIndex och upptäcker trunkering (#51)", async () => {
  // 1. Flera sidor med numberMatched (inkl. server som returnerar färre per sida än begärt pageSize)
  const calls: number[] = [];
  const res1 = await fetchWfsAllPages(async (startIndex) => {
    calls.push(startIndex);
    if (startIndex === 0) return { type: "FeatureCollection", features: [ptFeature(1), ptFeature(2)], numberMatched: 5 } as FeatureCollection & { numberMatched?: number };
    if (startIndex === 2) return { type: "FeatureCollection", features: [ptFeature(3), ptFeature(4)], numberMatched: 5 } as FeatureCollection & { numberMatched?: number };
    return { type: "FeatureCollection", features: [ptFeature(5)], numberMatched: 5 } as FeatureCollection & { numberMatched?: number };
  }, 10, 5);
  assert.deepEqual(calls, [0, 2, 4]);
  assert.equal(res1.features.length, 5);

  // 2. Utan numberMatched: hämtar vidare när sidan är full och stannar när sidan < pageSize
  const calls2: number[] = [];
  const res2 = await fetchWfsAllPages(async (startIndex) => {
    calls2.push(startIndex);
    if (startIndex === 0) return { type: "FeatureCollection", features: [ptFeature(1), ptFeature(2)] };
    return { type: "FeatureCollection", features: [ptFeature(3)] };
  }, 2, 5);
  assert.deepEqual(calls2, [0, 2]);
  assert.equal(res2.features.length, 3);

  // 3. Trunkerat svar (når maxPages med fler objekt kvar) kastar fel så det aldrig cachas
  await assert.rejects(
    () =>
      fetchWfsAllPages(
        async () => ({ type: "FeatureCollection", features: [ptFeature(1), ptFeature(2)], numberMatched: 100 } as FeatureCollection & { numberMatched?: number }),
        2,
        2
      ),
    /trunker/i
  );

  // 4. Servern slutar returnera objekt innan numberMatched uppnås -> kastar fel
  await assert.rejects(
    () =>
      fetchWfsAllPages(
        async (startIndex) =>
          startIndex === 0
            ? ({ type: "FeatureCollection", features: [ptFeature(1)], numberMatched: 10 } as FeatureCollection & { numberMatched?: number })
            : ({ type: "FeatureCollection", features: [], numberMatched: 10 } as FeatureCollection & { numberMatched?: number }),
        5,
        5
      ),
    /trunker/i
  );
});

/* ---------- #48 & #55: GPSJam-cache växer inte obegränsat och geokodning delar inte cache med LFV ---------- */

test("GPSJam behåller bara senaste datumet och lagrar inte rå CSV i memoryCache (#48, #55)", async () => {
  const origFetch = globalThis.fetch;
  let day = "2026-11-01";
  _testCaches.clear();

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("manifest.csv")) {
      return new Response(`date,num\n${day},1\n`, { status: 200 });
    }
    if (url.includes("-h3_4.csv")) {
      return new Response("hex,count_good_aircraft,count_bad_aircraft\n84088a1ffffffff,10,0\n", { status: 200 });
    }
    throw new Error(`Oväntad URL: ${url}`);
  }) as typeof fetch;

  try {
    const r1 = await gpsInterference(59.33, 18.07);
    assert.equal(r1.date, "2026-11-01");
    assert.equal(_testCaches.gpsJamSize(), 1);
    assert.equal(
      _testCaches.memoryKeys().some((k) => k.includes("-h3_4.csv")),
      false,
      "Rå GPSJam-CSV ska inte sparas kvar i memoryCache"
    );

    // Nytt dygn: cachen får fortfarande bara innehålla 1 datum (inte växa till 2)
    day = "2026-11-02";
    _testCaches.clearMemory();
    const r2 = await gpsInterference(59.33, 18.07);
    assert.equal(r2.date, "2026-11-02");
    assert.equal(_testCaches.gpsJamSize(), 1);
    assert.equal(
      _testCaches.memoryKeys().some((k) => k.includes("-h3_4.csv")),
      false
    );
  } finally {
    globalThis.fetch = origFetch;
    _testCaches.clear();
  }
});

test("geokodning har egen LRU-cache skild från LFV/SMHI och uasZones dubbellagras inte i memoryCache (#55)", async () => {
  const origFetch = globalThis.fetch;
  _testCaches.clear();

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("daim.lfv.se/geoserver/wfs")) {
      return new Response(JSON.stringify({ type: "FeatureCollection", features: [] }), { status: 200 });
    }
    if (url.includes("uas_zones_ED318.json")) {
      return new Response(JSON.stringify({ features: [] }), { status: 200 });
    }
    if (url.includes("nominatim.openstreetmap.org/search")) {
      return new Response(JSON.stringify([{ display_name: "Stockholm", lat: "59.33", lon: "18.07" }]), { status: 200 });
    }
    throw new Error(`Oväntad URL: ${url}`);
  }) as typeof fetch;

  try {
    await lfvLayer("mais:CTR");
    const lfvKey = _testCaches.memoryKeys().find((k) => k.includes("mais%3ACTR") || k.includes("mais:CTR"));
    assert.ok(lfvKey, "LFV-lagret ska ligga i memoryCache");

    await uasZones();
    assert.equal(
      _testCaches.memoryKeys().some((k) => k.includes("uas_zones_ED318.json")),
      false,
      "uasZones rådata ska inte dubbellagras i memoryCache"
    );

    const places = await searchPlace("Stockholm");
    assert.equal(places.length, 1);
    assert.equal(
      _testCaches.memoryKeys().some((k) => k.includes("nominatim.openstreetmap.org")),
      false,
      "Geokodning ska inte använda memoryCache"
    );
    assert.ok(
      _testCaches.geocodeKeys().some((k) => k.includes("nominatim.openstreetmap.org")),
      "Geokodning ska lagras i separat geocodeCache"
    );
  } finally {
    globalThis.fetch = origFetch;
    _testCaches.clear();
  }
});
