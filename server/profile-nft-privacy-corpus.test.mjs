import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { validateProfileNftArtSpec, createProfileNftArtSpec, publicProfileNftArtSpec, profileNftFeature, renderProfileNftArtPrompt } from "./profile-nft-art-spec.js";
import { hasProfileNftPrivateLiteral, hasProfileNftSourceOverlap, profileNftSafeVisuals } from "./profile-nft-privacy.js";
import { paletteDirection } from "./profile-nft-art-directions.js";
import { PROFILE_NFT_RANK_GEAR, PROFILE_NFT_FACES, PROFILE_NFT_FEATURES } from "../shared/profile-nft-art.js";

const fixture = JSON.parse(await readFile(new URL("../scripts/profile-nft-art-fixture.json", import.meta.url)));
const packet = (...tasks) => ({ tasks: tasks.map((task, i) => ({ ref: "work_" + (i+1), ...task })) });
const words = [
  "bolted", "brace", "mounted", "curved", "sharp", "clean", "solid", "thick", "thin", "smooth",
  "dark", "deep", "cold", "hard", "heavy", "narrow", "wide", "tall", "short", "small", "large",
  "upper", "lower", "inner", "outer", "vertical", "horizontal", "angled", "rounded", "boxy",
  "compact", "sleek", "rigid", "stiff", "matte", "metallic", "riveted", "brushed", "welded",
  "weathered", "scarred", "industrial", "mechanical", "optical", "thermal", "armored", "plated",
  "segmented", "jointed", "hinged", "vented", "slotted", "ribbed", "braided", "coiled", "looped",
  "panel", "panels", "plate", "plates", "casing", "frame", "bracket", "clamp", "strut", "latch",
  "hinge", "seam", "seams", "joint", "joints", "port", "ports", "socket", "module", "unit",
  "pod", "core", "node", "cell", "pack", "array", "mesh", "grille", "grate", "slot", "slit",
  "vent", "vents", "tube", "tubes", "pipe", "wire", "wires", "wiring", "cable", "cables",
  "conduit", "relay", "circuit", "sensor", "sensors", "scanner", "scope", "optic", "visor",
  "lens", "antenna", "aerial", "dish", "mast", "fin", "ridge", "crest", "guard", "shield",
  "mask", "helm", "helmet", "collar", "mantle", "jacket", "coat", "strap", "belt", "harness",
  "buckle", "rim", "edge", "line", "lines", "block", "blocks", "slab", "wedge", "strip", "band",
  "ring", "halo", "glow", "glowing", "lit", "dim", "bright", "pale", "dull", "muted", "shadow",
  "contrast", "outline", "silhouette", "surface", "finish", "texture", "metal", "alloy", "iron",
  "copper", "silver", "bronze", "chrome", "titanium", "carbon", "steel", "black", "grey", "white",
  "cheek", "cheekbone", "jaw", "jawline", "chin", "brow", "forehead", "temple", "skull", "crown",
  "neck", "throat", "shoulder", "shoulders", "chest", "torso", "head", "face", "eye", "eyes",
  "nose", "mouth", "ear", "hair", "skin", "left", "right", "center", "side", "front", "back",
  "build", "built", "fixed", "fitted", "set", "cast", "cut", "split", "worn", "marked", "lined",
  "running", "extending", "rising", "standing", "curving", "wrapping", "covering", "framing",
  "projecting", "protruding", "jutting", "sweeping", "arcing", "bolting", "resting", "hovering",
];
const kimiFields = [
  "A heavy angular sensor pod mounted to the viewer's right temple, jutting clear of the outline with a riveted steel casing. The upper brow and right cheekbone are brushed steel plate; the lower jaw and left cheek remain skin.",
  "The head is level and turned slightly to the viewer's right.",
  "A thick braided conduit running from beneath the pod into the collar, and a matte black chin strap along the jawline.",
  "Transparent background; nothing behind the figure.",
  "The single light sits inside the horizontal optical slit of the pod. Large casing panels are steel grey, while the collar, conduit, and strap are flat black.",
];
const kimi = { ...fixture, ...Object.fromEntries(["form","pose","details","environment","ink"].map((key,i) => [key,kimiFields[i]])) };
const tasks = [...[
  { title: "Mounted volume check on Fly worker", description: "Confirm disk free space." },
  { title: "Angular frontend cleanup", description: "Drop legacy module." },
  { title: "Pod restart alert tuning", description: "Silence brief blips." },
  { title: "Upper bound validation fix", description: "Clamp max items." },
  { title: "Lower latency RPC routing", description: "Prefer local peer." },
  { title: "Panel layout spacing tweak", description: "Align header buttons." },
  { title: "Horizontal scroll bug on mobile", description: "Fix overflow width." },
  { title: "Optical character recognition test", description: "Benchmark accuracy." },
  { title: "Matte theme color tokens", description: "Adjust contrast ratio." },
  { title: "Thick border style in table", description: "Match design system." },
  { title: "Braided stream merge helper", description: "Order events by timestamp." },
  { title: "Conduit worker startup script", description: "Add health probe." },
  { title: "Riveted design spec review", description: "Approve final layout." },
  { title: "Brushed up onboarding copy", description: "Clarify wallet steps." },
  { title: "Casing bug in handle lookup", description: "Normalize to lowercase." },
  { title: "Strap on extra telemetry tags", description: "Track route latency." },
], ...[
  { title: "Deploy validator node to testnet", description: "Configure systemd unit. Verify peering and sync." },
  { title: "Review PR for API rate limits", description: "Check burst window. Ensure postgres bucket updates cleanly." },
  { title: "Build weekly alignment report", description: "Summarize top contributors. Check scoring formula." },
  { title: "Fix wallet unlock dialog", description: "Clear stale state on cancel. Handle empty mnemonic." },
  { title: "Update docs for staking flow", description: "Explain delegation steps. Add screenshots." },
  { title: "Audit smart contract permissions", description: "Verify owner roles. Test pause and unpause." },
  { title: "Refactor task projection queries", description: "Remove duplicate joins. Lower latency under load." },
  { title: "Create monitoring dashboard", description: "Track queue depth and worker health. Alert on stall." },
  { title: "Write unit tests for bridge", description: "Cover edge cases. Check replay protection." },
  { title: "Brace for mainnet launch checklist", description: "Run dry run. Confirm backups and keys." },
], ...[
  "Bolted rack mount installation",
  "Brace matching refactor in editor",
  "Housing market research memo",
  "Angular telemetry widget fix",
  "Matte dark theme polish",
  "Metallic icon shader review",
  "Riveted chassis tolerance check",
  "Brushed aluminum enclosure quote",
  "Cranial nerve paper summary",
  "Visor UI overlay bug",
  "Circuit breaker retry logic",
  "Conduit proxy deployment",
  "Relay server uptime monitor",
  "Flange gasket CAD export",
  "Welded frame stress report",
  "Weathered concrete texture pack",
  "Monolithic service split plan",
  "Industrial IoT gateway audit",
  "Mechanical keyboard firmware",
  "Optical transceiver benchmark",
  "Thermal paste replacement",
  "Build high-contrast button style",
  "Fix non-blocking queue drain",
  "Test close-up portrait crop",
  "Update heavy-duty backup job",
  "Check well-worn migration path",
  "Draft mid-tier pricing spec",
  "Run pre-commit lint hook",
].map(title => ({title}))];

const titleFile = async name => (await readFile(new URL(`../scripts/fixtures/profile-nft/${name}.txt`, import.meta.url), "utf8")).trim().split("\n");
const reviewedTitles = await titleFile("review-titles");
const additionalTitles = await titleFile("work-titles");
const cap = word => word[0].toUpperCase() + word.slice(1);

async function generate(spec, sourcePacket, options = {}) {
  let calls = 0;
  const result = await createProfileNftArtSpec({ sourcePacket, jobId: "fixture_job", env: { VERCEL_KIMI_API_KEY: "fixture" }, ...options,
    fetchImpl: async () => Response.json({ choices: [{ message: { content: JSON.stringify(++calls === 1 ? spec : { approved: true, findings: [], spec }) } }] }),
  });
  assert.equal(calls, 2);
  return result;
}

async function assertUnchanged(spec, source) {
  validateProfileNftArtSpec(spec, source);
  assert.deepEqual((await generate(spec, source)).artSpec, publicProfileNftArtSpec(spec), source.tasks[0].title);
}

test("225 ordinary words survive every capitalization without rejection or repair", async t => {
  const warnings = t.mock.method(console, "warn", () => {});
  assert.equal(new Set(words).size, 225);
  for (const word of words) {
    const spec = { ...fixture, ink: "The figure has a " + word + " detail on the side." };
    for (const task of [
      { title: "fix the " + word + " module" }, { title: cap(word) + " task item" },
      { title: "Fix the " + cap(word) + " Module" }, { title: "VERIFY " + word.toUpperCase() + " BEHAVIOR" },
      { description: "Check " + cap(word) + " behavior." },
    ]) {
      await assertUnchanged(spec, packet(task));
      const display = task.title && task.title === task.title.toUpperCase() ? word.toUpperCase() : cap(word);
      await assertUnchanged({ ...spec, ink: display + " detailing surrounds a polished spiral." }, packet(task));
    }
  }
  assert.equal(warnings.mock.callCount(), 0);
});

test("ordinary titles preserve both portraits individually and in member histories", async t => {
  const warnings = t.mock.method(console, "warn", () => {});
  assert.equal(reviewedTitles.length, 75);
  assert.ok(new Set(additionalTitles.filter(title => !reviewedTitles.includes(title))).size >= 200);
  const all = [...tasks, ...[...reviewedTitles, ...additionalTitles].map(title => ({ title }))];
  for (const spec of [fixture, kimi]) {
    for (const task of all) await assertUnchanged(spec, packet(task));
    for (let i = 0; i < all.length; i += 200) await assertUnchanged(spec, packet(...all.slice(i, i+200)));
  }
  assert.equal(warnings.mock.callCount(), 0);
});

test("ordinary visual terms in unrelated tasks pass strict validation", () => {
  for (const [,prose,title] of [
  ["bolted", "A heavy bolted plate on the cheek", "Bolted rack mount installation"],
  ["brace", "A narrow steel jaw brace on the left", "Brace matching refactor"],
  ["angular", "An angular steel visor across the eyes", "Angular component migration"],
  ["matte", "Matte black casing around the collar", "Matte icon pack export"],
  ["metallic", "Metallic vents along the temple", "Metallic finish spec"],
  ["riveted", "Riveted steel plates over the brow", "Riveted enclosure CAD"],
  ["brushed", "Brushed grey steel across the jaw", "Brushed metal theme"],
  ["welded", "Welded seam down the left cheek", "Welded frame review"],
  ["weathered", "Weathered steel skull cap", "Weathered paint test"],
  ["industrial", "Industrial exhaust vent at the neck", "Industrial sensor calibration"],
  ["mechanical", "Mechanical shutter over one eye", "Mechanical keyboard layout"],
  ["optical", "Optical lens mounted at the brow", "Optical fiber routing"],
  ["thermal", "Thermal fins rising from the collar", "Thermal throttling fix"],
  ["circuit", "Dark circuit seam along the temple", "Circuit breaker timeout"],
  ["conduit", "Thick conduit curving to the collar", "Conduit service deploy"],
  ["relay", "A relay pod bolted to the skull", "Relay node monitoring"],
  ["high-contrast", "High-contrast flat shading on steel", "Build high-contrast cards"],
  ["heavy-duty", "Heavy-duty armored neck brace", "Test heavy-duty worker"],
  ["sub-task -> sub-dermal", "A sub-dermal implant ridge", "Create sub- task list"],
  ["v1- -> substring", "A v1-style collar", "Fix v1- migration"],
  ["non- -> substring", "A non-reflective plate", "Check non-blocking IO"],
]) validateProfileNftArtSpec({...fixture, ink: prose}, packet({title}));
});

test("literal formats and ordinary prose", () => {
  for (const literal of ["4111-1111-1111-1111", "4111 1111 1111 1111", "4111111111111111",
    "lnbc100n1p3xyzabcdefghijklmno", "pf1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh", "bc1q" + "a2".repeat(19), "npub1" + "q".repeat(58), "nsec1" + "q".repeat(58),
    "1" + "Ab2".repeat(11), "7" + "Bc3".repeat(14), "X" + "Cd4".repeat(15), "2001:db8::1",
    "2001:0db8:85a3:0000:0000:8a2e:0370:7334", "415-555-0199", "(415) 555-0199", "+1 415 555 0199", "123-45-6789",
    "2026-04-15", "50kPFT", "100 SOL", "100 CAD", "10 CHF", "250k", "localhost:8080", "host．example．org", "＄250,000",
    "user@example.org", "USD 500", "1.5 million dollars", "path/to/file", "C:\\fixture", "0x" + "ac".repeat(20)]) {
    assert.equal(hasProfileNftPrivateLiteral("Steel around " + literal + "."), true, literal);
  }
  for (const prose of ["A head/shoulders bust", "Flat black/grey armor", "An on/off toggle", "Cold steel armor.The visor",
    "Cold steel armor.Black collar", "Steel visor.White rim", "Heavy plate.In shadow", "Dark armor.It glows", "A 2m tall silhouette", "4k sharp pixel edges", "Heavy plates, e.g. shoulder guards", "A v2.0 visor slit", "A 3.5mm jack", "16-bit pixel art portrait"]) {
    assert.equal(hasProfileNftPrivateLiteral(prose), false, prose);
  }
});
test("correct sentence spacing before publication while retaining domain checks", async () => {
  const spec = { ...fixture, ink: "Cold steel armor.Black collar." };
  const normal = await generate(spec, packet({title: "Finish artwork"}));
  assert.equal(normal.artSpec.ink, "Cold steel armor. Black collar.");
  assert.ok(!normal.prompt.includes("armor.Black"));
  assert.throws(() => validateProfileNftArtSpec(spec, packet({title: "Check https://armor.black/metrics"})), {code:"profile_nft_privacy_source_overlap"});
  for (const domain of ["armor.Black", "See plate.In today", "host.It", "cold.armor.Black", "steel armor.Black:80 collar", "steel armor.Black/path collar"]) {
    assert.equal(hasProfileNftPrivateLiteral(domain), true, domain);
  }
});

test("cross-field phrases, names and complete source tokens", () => {
  for (const [fields,title] of [[["Snow in the winter", "invoice rides high"], "Check the winter invoice"],
    [["the square pos mark"], "Integrate Square POS"], [["a line of acme falcons"], "Ship Acme Falcon"], [["under the Alice Vance crest"], "Check Alice Vance's invoice"],
    [["an alice vance crest"], "Alice Vance"], [["a saffron escrow stamp"], "Reconcile saffron escrow"], [["steel q3-2026 trim"], "Check q3-2026"]]) {
    assert.equal(hasProfileNftSourceOverlap(fields, [{title}]), true, title);
  }
  for (const [art,title] of [["a stripe on the lens","Call Stripe"], ["a square ridge","Integrate Square POS"], ["steel acmes","Shipped Acme integration"]]) {
    assert.equal(hasProfileNftSourceOverlap([art], [{title}]), false, title);
  }
  for (const title of ["Done. Bolted rack", "Done! Bolted rack", "Done: Bolted rack", "Done\n- Bolted rack"]) {
    assert.equal(hasProfileNftSourceOverlap(["A bolted jaw"], [{title}]), false);
  }
});
test("every software line survives adversarial titles and mixed fields without repairs", async t => {
  const warnings = t.mock.method(console, "warn", () => {});
  const {who, age, skin, build, hair} = PROFILE_NFT_FACES;
  const lines = [...PROFILE_NFT_RANK_GEAR, ...Object.values(profileNftSafeVisuals),
    "none. No skin, eyes, nose or mouth anywhere; the head is entirely machine"];
  for (const family of PROFILE_NFT_FEATURES.family) for (const side of PROFILE_NFT_FEATURES.side) lines.push(family + ", on " + side);
  for (const w of who) for (const a of age) for (const s of skin) for (const b of build) for (const h of hair) lines.push(`where skin shows, ${w}, ${a}, ${s} skin, ${b}, with ${h}`);
  for (const line of lines) {
    const terms = line.match(/[a-z]+/gi).map(cap);
    const source = packet({ title: terms.join(" ") }, { title: "Fix the Collar and Armor" },
      ...terms.map(term => ({ title: "Check the " + term + " Module" })));
    await assertUnchanged({ ...fixture, form: line, environment: profileNftSafeVisuals.environment }, source);
  }
  assert.equal(warnings.mock.callCount(), 0);
});

test("software palette instructions remain usable when copied into titles", async t => {
  const warnings = t.mock.method(console, "warn", () => {});
  const palette = ["black", "red", "green", "blue", "white"];
  for (const disc of palette) for (const accent of palette.filter(color => color !== disc)) {
    const line = paletteDirection([disc, accent]);
    await assertUnchanged({ ...fixture, ink: line }, packet({title: line.toUpperCase()}));
  }
  assert.equal(warnings.mock.callCount(), 0);
});

test("trusted fallback fields bound the source scan on both sides", () => {
  const safe = profileNftSafeVisuals.pose;
  for (const title of ["hatch the figure", "one side bronze", "hatch bronze", safe]) {
    for (const text of [safe, safe.toUpperCase()]) assert.equal(hasProfileNftSourceOverlap(["violet hatch", text, "bronze ivy"], [{title}]), false, title);
  }
});

test("a genuine leak repairs exactly its field, logs only the reason and job, and keeps the portrait traits", async t => {
  const warnings = t.mock.method(console, "warn", () => {});
  const source = packet({ title: "Configure On-Call rotation" }, { title: "Run A/B test" }, {title: "Migrate to The Graph"});
  for (const seed of ["fixture-seed", ""]) for (const face of ["woman", "man", "none", ""]) {
    const clean = renderProfileNftArtPrompt(kimi, seed, face);
    for (const key of Object.keys(profileNftSafeVisuals)) {
      const candidate = { ...kimi, [key]: kimi[key] + " Engrave 100 CAD here." };
      assert.throws(() => validateProfileNftArtSpec(candidate, source), {code: "profile_nft_privacy_mechanical_leak"});
      const { artSpec, prompt } = await generate(candidate, source, {seed, face});
      assert.deepEqual(artSpec, { ...publicProfileNftArtSpec(kimi), [key]: profileNftSafeVisuals[key] });
      assert.ok(!prompt.includes("100 CAD"));
      assert.equal(prompt.split("APPROVED ANONYMOUS")[0], clean.split("APPROVED ANONYMOUS")[0]);
      if (seed) assert.ok(prompt.includes(profileNftFeature(seed)));
      assert.deepEqual(warnings.mock.calls.at(-1).arguments, ["profile_nft_spec_repaired", {
        jobId: "fixture_job", fields: { [key]: "profile_nft_privacy_mechanical_leak" },
      }]);
    }
  }
  assert.equal(warnings.mock.callCount(), 40);
});
test("a phrase spanning fields is broken once and independent literals are repaired locally", async t => {
  const warnings = t.mock.method(console, "warn", () => {});
  const spec = { ...fixture, form: "Steel around the winter", pose: "invoice on the left.", ink: "Engrave 100 CAD here." };
  const source = packet({title:"Review the winter invoice"});
  const result = await generate(spec, source);
  assert.deepEqual(result.artSpec, { ...publicProfileNftArtSpec({ ...spec, ink: fixture.ink }), pose: profileNftSafeVisuals.pose, ink: profileNftSafeVisuals.ink });
  assert.deepEqual(warnings.mock.calls[0].arguments, ["profile_nft_spec_repaired", {jobId: "fixture_job", fields: {
    pose: "profile_nft_privacy_source_overlap", ink: "profile_nft_privacy_mechanical_leak",
  }}]);
  assert.ok(!result.prompt.includes("100 CAD") && !result.prompt.includes("invoice"));
});
