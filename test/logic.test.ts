import "./setup";
import test from "node:test";
import assert from "node:assert/strict";
import { parseNotamCoord } from "@/lib/sources";
import { parseLocalStockholm, toLocalInput } from "@/lib/format";
import { scheduleStatus } from "@/lib/fleet";
import { lowerFt, hasDarknessInWindow, parseUasLowerMeters, computeMaxHeight, computeBriefingStatus, type SourceStatus } from "@/lib/briefing";
import { droneRules } from "@/lib/rules";
import { getAreaDetails } from "@/lib/area-info";
import { isInSweden } from "@/lib/boundary";

test("parseNotamCoord parses coordinates correctly", () => {
  const coord = parseNotamCoord("5641N01617E");
  assert.ok(coord !== null);
  const [lon, lat] = coord;
  assert.ok(Math.abs(lat - 56.6833) < 0.001);
  assert.ok(Math.abs(lon - 16.2833) < 0.001);

  assert.equal(parseNotamCoord(null), null);
  assert.equal(parseNotamCoord(""), null);
  assert.equal(parseNotamCoord("invalid"), null);
});

test("parseLocalStockholm and toLocalInput handle Stockholm time", () => {
  // Sommartid (UTC+2)
  const dSummer = parseLocalStockholm("2026-06-15T12:00");
  assert.equal(dSummer.toISOString(), "2026-06-15T10:00:00.000Z");
  assert.equal(toLocalInput(dSummer), "2026-06-15T12:00");

  // Vintertid (UTC+1)
  const dWinter = parseLocalStockholm("2026-01-15T12:00");
  assert.equal(dWinter.toISOString(), "2026-01-15T11:00:00.000Z");
  assert.equal(toLocalInput(dWinter), "2026-01-15T12:00");
});

test("scheduleStatus calculates overdue and soon thresholds", () => {
  const now = new Date("2026-05-20T12:00:00Z");

  // Inte förfallen, gott om tid kvar (gjord för 5 dagar sedan, intervall 30)
  const sOk = {
    id: "1",
    drone_id: "d1",
    name: "Service",
    interval_days: 30,
    interval_hours: null,
    last_done_at: "2026-05-15T12:00:00Z",
    last_done_hours: 0,
    active: 1,
  };
  const stOk = scheduleStatus(sOk, 0, now);
  assert.equal(stOk.overdue, false);
  assert.equal(stOk.soon, false);

  // Snart förfallen (20 dagar sedan av 30 dagar -> 10 dagar kvar (< 14 dagar))
  const sSoon = { ...sOk, last_done_at: "2026-04-30T12:00:00Z" };
  const stSoon = scheduleStatus(sSoon, 0, now);
  assert.equal(stSoon.overdue, false);
  assert.equal(stSoon.soon, true);

  // Förfallen (35 dagar sedan)
  const sOverdue = { ...sOk, last_done_at: "2026-04-15T12:00:00Z" };
  const stOverdue = scheduleStatus(sOverdue, 0, now);
  assert.equal(stOverdue.overdue, true);

  // Timintervall förfallet (intervall 10 h, kört 12 h)
  const sHoursOverdue = {
    id: "2",
    drone_id: "d1",
    name: "Timservice",
    interval_days: null,
    interval_hours: 10,
    last_done_at: null,
    last_done_hours: 0,
    active: 1,
  };
  const stHours = scheduleStatus(sHoursOverdue, 12, now);
  assert.equal(stHours.overdue, true);
});

test("lowerFt parses altitude strings from LFV", () => {
  assert.equal(lowerFt("GND"), 0);
  assert.equal(lowerFt("SFC"), 0);
  assert.equal(lowerFt("FL95"), 9500);
  assert.equal(lowerFt("FL120"), 12000);
  assert.equal(lowerFt("1500"), 1500);
  assert.equal(lowerFt(""), 0);
  assert.equal(lowerFt(null), 0);
});

test("droneRules categorizes classes and MTOM correctly", () => {
  assert.equal(droneRules(null).subcategory, "Okänd");

  // C0 / under 250g
  const dC0 = { name: "Mini", model: "DJI Mini", mtom_g: 249, class_mark: "C0" };
  assert.equal(droneRules(dC0).subcategory, "A1");

  // C1
  const dC1 = { name: "Air", model: "DJI Air", mtom_g: 720, class_mark: "C1" };
  assert.equal(droneRules(dC1).subcategory, "A1");

  // C2
  const dC2 = { name: "Mavic", model: "DJI Mavic", mtom_g: 1050, class_mark: "C2" };
  assert.ok(droneRules(dC2).subcategory.includes("A2"));

  // Oklassad > 250 g
  const dLegacy = { name: "Phantom", model: "Phantom 4", mtom_g: 1380, class_mark: "none" };
  assert.equal(droneRules(dLegacy).subcategory, "A3");

  // STS
  const dSTS = { name: "M300", model: "Matrice 300", mtom_g: 7000, class_mark: "C5" };
  assert.ok(droneRules(dSTS).subcategory.includes("Specifik"));
});

test("isInSweden validates coordinates against Swedish boundaries", () => {
  // Sverige
  assert.equal(isInSweden(59.33, 18.06), true); // Stockholm
  assert.equal(isInSweden(57.70, 11.97), true); // Göteborg
  assert.equal(isInSweden(55.60, 13.00), true); // Malmö
  assert.equal(isInSweden(57.63, 18.30), true); // Visby (Gotland)
  assert.equal(isInSweden(56.66, 16.36), true); // Kalmar
  assert.equal(isInSweden(67.85, 20.22), true); // Kiruna

  // Utanför Sverige
  assert.equal(isInSweden(55.67, 12.56), false); // Köpenhamn
  assert.equal(isInSweden(59.91, 10.75), false); // Oslo
  assert.equal(isInSweden(60.17, 24.94), false); // Helsingfors
  assert.equal(isInSweden(48.85, 2.35), false); // Paris
});

/* ---------- #47: Mörkerflygning mitt i flygfönstret ---------- */

test("hasDarknessInWindow: upptäcker mörker mitt i fönstret även när start och slut har dagsljus (#47)", () => {
  // Stockholm 1 juni 20:00–05:00 svensk tid (sommartid UTC+2): sol uppe vid start och slut, men nere vid midnatt
  const from = parseLocalStockholm("2026-06-01T20:00");
  const to = parseLocalStockholm("2026-06-02T05:00");
  assert.equal(hasDarknessInWindow(from, to, 59.33, 18.07), true);

  // Mitt på dagen i juni: inget mörker
  const dayFrom = parseLocalStockholm("2026-06-01T10:00");
  const dayTo = parseLocalStockholm("2026-06-01T14:00");
  assert.equal(hasDarknessInWindow(dayFrom, dayTo, 59.33, 18.07), false);

  // Vinterkväll: mörkt vid slutet
  const eveFrom = parseLocalStockholm("2026-01-15T14:00");
  const eveTo = parseLocalStockholm("2026-01-15T17:00");
  assert.equal(hasDarknessInWindow(eveFrom, eveTo, 59.33, 18.07), true);
});

/* ---------- #54: Max flyghöjd för UAS-zoner (ft, decimaler, versalt M, AMSL) ---------- */

test("parseUasLowerMeters och computeMaxHeight tolkar fot, decimaler, versalt M och hanterar AMSL (#54)", () => {
  assert.deepEqual(parseUasLowerMeters("60 m AGL"), { meters: 60, reference: "AGL" });
  assert.deepEqual(parseUasLowerMeters("45.7 m AGL"), { meters: 45, reference: "AGL" });
  assert.deepEqual(parseUasLowerMeters("200 ft AGL"), { meters: 60, reference: "AGL" });
  assert.deepEqual(parseUasLowerMeters("150 FT AGL"), { meters: 45, reference: "AGL" });
  assert.deepEqual(parseUasLowerMeters("90 M AGL"), { meters: 90, reference: "AGL" });
  assert.deepEqual(parseUasLowerMeters("120 m AMSL"), { meters: 120, reference: "AMSL" });
  assert.equal(parseUasLowerMeters("0 m AGL")?.meters, 0);
  assert.equal(parseUasLowerMeters(undefined), null);

  // Fot och decimaler sänker maxHeight under 120 m
  const rFt = computeMaxHeight([{ layer: "UAS", name: "Zon A", severity: "permission", lower: "200 ft AGL" }]);
  assert.equal(rFt.maxHeight.m, 60);
  assert.match(rFt.maxHeight.reason, /Zon A/);
  assert.deepEqual(rFt.amslZones, []);

  const rDec = computeMaxHeight([{ layer: "UAS", name: "Zon B", severity: "caution", lower: "45.7 m AGL" }]);
  assert.equal(rDec.maxHeight.m, 45);

  const rUpper = computeMaxHeight([{ layer: "UAS", name: "Zon C", severity: "permission", lower: "90 M AGL" }]);
  assert.equal(rUpper.maxHeight.m, 90);

  // AMSL behandlas inte blint som AGL utan rapporteras separat för varning
  const rAmsl = computeMaxHeight([{ layer: "UAS", name: "Zon AMSL", severity: "permission", lower: "80 m AMSL" }]);
  assert.equal(rAmsl.maxHeight.m, 120);
  assert.deepEqual(rAmsl.amslZones, ["Zon AMSL"]);

  // info-zoner sänker inte maxHeight
  const rInfo = computeMaxHeight([{ layer: "UAS", name: "InfoZon", severity: "info", lower: "30 m AGL" }]);
  assert.equal(rInfo.maxHeight.m, 120);
});

/* ---------- #50: Briefingstatus vid farligt väder, SMHI-varning, hög GPS-störning eller saknad prognos ---------- */

test("computeBriefingStatus ger inte OK vid röd vind, åska, SMHI-varning, hög GPS-störning eller saknad väderprognos (#50)", () => {
  const okSources: SourceStatus[] = [
    { key: "rsta", label: "RSTA", group: "LFV", ok: true },
    { key: "smhi", label: "SMHI", group: "Övrigt", ok: true },
  ];

  // Allt lugnt → OK
  assert.equal(
    computeBriefingStatus({ hits: [], sources: okSources, notices: [{ level: "info" }], warningsCount: 0, weatherMissing: false }),
    "OK"
  );

  // Röd vind / åska / hög GPS-störning (danger-notis) → minst CAUTION
  assert.equal(
    computeBriefingStatus({ hits: [], sources: okSources, notices: [{ level: "danger" }], warningsCount: 0, weatherMissing: false }),
    "CAUTION"
  );

  // Aktiv SMHI-varning → minst CAUTION
  assert.equal(
    computeBriefingStatus({ hits: [], sources: okSources, notices: [], warningsCount: 1, weatherMissing: false }),
    "CAUTION"
  );

  // Saknad väderprognos för flygfönstret → inte OK
  assert.equal(
    computeBriefingStatus({ hits: [], sources: okSources, notices: [{ level: "warn" }], warningsCount: 0, weatherMissing: true }),
    "CAUTION"
  );

  // PERMISSION trumfar alltid
  assert.equal(
    computeBriefingStatus({ hits: [{ severity: "permission" }], sources: okSources, notices: [{ level: "danger" }], warningsCount: 1, weatherMissing: true }),
    "PERMISSION"
  );

  // Kritisk källa saknas → INCOMPLETE (om inte PERMISSION)
  const failedSources: SourceStatus[] = [{ key: "rsta", label: "RSTA", group: "LFV", ok: false }];
  assert.equal(
    computeBriefingStatus({ hits: [], sources: failedSources, notices: [{ level: "danger" }], warningsCount: 0, weatherMissing: false }),
    "INCOMPLETE"
  );
  assert.equal(
    computeBriefingStatus({ hits: [{ severity: "permission" }], sources: failedSources, notices: [{ level: "danger" }], warningsCount: 0, weatherMissing: false }),
    "PERMISSION"
  );
});

/* ---------- #56: Dubblerad C0-regel och oenkodat nvrid ---------- */

test("droneRules för C0 och <250 g innehåller inga dubblerade regler (#56)", () => {
  const c0 = droneRules({ name: "Mini", model: "DJI Mini", mtom_g: 249, class_mark: "C0" });
  assert.equal(new Set(c0.rules).size, c0.rules.length, `Dubbletter i regler: ${c0.rules.join(" | ")}`);

  const legacySub250 = droneRules({ name: "Tiny", model: "Whoop", mtom_g: 150, class_mark: "none" });
  assert.equal(new Set(legacySub250.rules).size, legacySub250.rules.length);
});

test("getAreaDetails URL-kodar nvrid i alla länkar (#56)", () => {
  const det = getAreaDetails({
    layer: "NR",
    layerLabel: "Naturreservat",
    name: "Testreservat",
    severity: "caution",
    rule: "",
    props: { nvrid: "2000&foo=bar#frag" },
  });
  assert.ok(det.infoUrl?.includes("nvrid=2000%26foo%3Dbar%23frag"), `infoUrl var: ${det.infoUrl}`);
  const nvLink = det.links.find((l) => l.url.includes("skyddadnatur.naturvardsverket.se"));
  assert.ok(nvLink?.url.includes("nvrid=2000%26foo%3Dbar%23frag"), `link url var: ${nvLink?.url}`);
});

test("getAreaDetails returnerar titel, typsetikett, allvarlighetsgrad och badgeklass för varje nivå (#69)", () => {
  const perm = getAreaDetails({
    layer: "RWY5K",
    layerLabel: "5 km-zon runt bana",
    name: "ESSA Arlanda",
    severity: "permission",
    rule: "Tillstånd krävs",
    props: {},
  });
  assert.equal(perm.title, "ESSA Arlanda");
  assert.equal(perm.typeLabel, "5 km-zon runt bana");
  assert.equal(perm.severityLabel, "Tillstånd krävs");
  assert.equal(perm.badgeClass, "b-danger");

  const caution = getAreaDetails({
    layer: "CTR",
    layerLabel: "",
    name: "Bromma CTR",
    severity: "caution",
    rule: "Kontrollzon",
    props: {},
  });
  assert.equal(caution.title, "Bromma CTR");
  assert.equal(caution.typeLabel, "CTR");
  assert.equal(caution.severityLabel, "Försiktighet");
  assert.equal(caution.badgeClass, "b-warn");

  const info = getAreaDetails({
    layer: "N2000",
    layerLabel: "Natura 2000",
    name: "Skärgården",
    severity: "info",
    rule: "Natura 2000",
    props: {},
  });
  assert.equal(info.title, "Skärgården");
  assert.equal(info.typeLabel, "Natura 2000");
  assert.equal(info.severityLabel, "Info");
  assert.equal(info.badgeClass, "b-info");
});
