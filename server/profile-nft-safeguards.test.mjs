import assert from "node:assert/strict";
import test from "node:test";
import { Readable } from "node:stream";
import { readFile } from "node:fs/promises";
import sharp from "sharp";
import { reviewRenderedProfileNftImage } from "./profile-nft-image-review.js";
import { classifyProfileNftGenerationFailure } from "./profile-nft-failures.js";
import { composeProfileNftBadge } from "./profile-nft-badge.js";
import { validateProfileNftArtSpec, publicProfileNftArtSpec } from "./profile-nft-art-spec.js";
import { metadataForNft } from "./profile-nft-mint.js";
import { publicProfileFromParts } from "./repositories/profile-public.js";
import { enforceRoutePolicy } from "./server-http-boundary.js";
import { mergeDualChainNftList } from "../src/features/profile/dual-chain-nfts.js";
import { PROFILE_NFT_RANK_GEAR } from "../shared/profile-nft-art.js";

const spec = JSON.parse(await readFile(new URL("../scripts/profile-nft-art-fixture.json", import.meta.url)));
const art = { ...publicProfileNftArtSpec(spec), face: "man" };
const nft = { imageCid: "fixture", title: "Steel Operator", status: "generated", metadataJson: { art }, promptDigest: "private" };
const clean = { approved: true, privacy_violations: [], art_direction_violations: [], title: nft.title };
function review(replies, images = []) {
  return reviewRenderedProfileNftImage({ imageBase64: "fixture", env: { VERCEL_AI_GATEWAY_API_KEY: "fixture" },
    fetchImpl: async (_url, init) => {
      images.push(JSON.parse(init.body).messages.at(-1).content.at(-1).image_url.url);
      const reply = replies.length > 1 ? replies.shift() : replies[0];
      return Response.json({ choices: [{ message: { content: typeof reply === "string" ? reply : JSON.stringify(reply) } }] });
    } });
}
test("malformed vision replies retry the same image, then fail closed", async () => {
  for (const malformed of [{ privacy_violations: [] }, { ...clean, extra: false }, { ...clean, approved: 1 },
    { ...clean, title: null }, { ...clean, title: "" }, { ...clean, privacy_violations: "none" }, { ...clean, art_direction_violations: ["unknown"] }, "null", "[]", "{"]) {
    const images = [];
    assert.equal((await review([malformed, clean], images)).approved, true);
    assert.deepEqual(images, Array(2).fill("data:image/png;base64,fixture"));
    await assert.rejects(review([malformed]), { code: "profile_nft_image_review_invalid" });
  }
});
test("fenced JSON passes the same strict review on its first call", async () => {
  const images = [];
  const fence = reply => "```json\n" + JSON.stringify(reply) + "\n```";
  assert.equal((await review([fence(clean)], images)).approved, true);
  assert.equal(images.length, 1);
  await assert.rejects(review([fence({...clean, approved: 1})]), {code:"profile_nft_image_review_invalid"});
});
test("hard findings reject even when approved, opinions are retained", async () => {
  for (const finding of ["weapons_gore_or_offensive", "no_readable_central_figure", "emblem_or_symbol_as_subject", "collage_or_diagram"]) {
    await assert.rejects(review([{ ...clean, art_direction_violations: [finding, "prompt_mismatch"] }]), { code: "profile_nft_generated_image_art_direction_rejected" });
  }
  await assert.rejects(review([{ ...clean, approved: false }]), { code: "profile_nft_generated_image_art_direction_rejected" });
  assert.deepEqual((await review([{ ...clean, approved: false, art_direction_violations: ["generic_or_stock"] }])).artDirectionNotes, ["generic_or_stock"]);
});
const packet = (description) => ({ tasks: [{ ref: "work_1", title: "", description }] });
test("private literals are blocked independently of the packet", () => {
  for (const literal of ["pf" + "a1".repeat(20), "r" + "A".repeat(32), "192.168.10.42", "internal.acme.io", "github.com/alice/secret", "/private/files", "notes/private/hidden",
    "$250,000", "50k PFT", "100 USDC"]) {
    assert.throws(() => validateProfileNftArtSpec({ ...spec, ink: "Steel around " + literal }, packet("")), { code: "profile_nft_privacy_mechanical_leak" }, literal);
  }
});
test("source phrases, names and short codes cannot be copied", () => {
  for (const text of ["Alice Vance", "Stripe Atlas", "the winter invoice", "q3-2026"]) {
    assert.throws(() => validateProfileNftArtSpec({ ...spec, ink: "Patterns of " + text.toLowerCase() }, packet("Delivered " + text)), { code: "profile_nft_privacy_source_overlap" }, text);
  }
});
test("software-supplied phrases remain usable even when the evidence contains them", () => {
  for (const text of [...PROFILE_NFT_RANK_GEAR, "where skin shows, a woman, young, deep brown skin, heavy-jawed, with tight braids tied back", "a single tall blade-like cooling fin rising from the skull", "a bald, scarred scalp", "pixel-art", "off-grid"]) {
    validateProfileNftArtSpec({ ...spec, form: "Drawn with " + text }, packet(text));
  }
});
test("member gallery and hero expose only display fields", () => {
  const profile = publicProfileFromParts({ nfts: [nft], heroNft: nft });
  for (const item of [profile.heroNft, ...profile.nfts]) {
    assert.deepEqual(Object.keys(item).sort(), item === profile.heroNft ? ["imageCid", "imageGatewayUrl", "metadataJson", "title"] : ["imageCid", "imageGatewayUrl", "metadataJson", "minted", "selected", "title"]);
    assert.deepEqual(Object.keys(item.metadataJson.art).sort(), ["colors", "creature", "creature_level", "hyperstition", "momentum"]);
  }
});
test("new mint metadata removes even historical face choices and uses the rank label", () => {
  const meta = metadataForNft(nft);
  assert.equal(meta.art.face, undefined);
  for (const field of ["form","pose","details","environment","ink"]) assert.equal(Object.hasOwn(meta.art,field), false);
  assert.deepEqual(meta.art.color_scores, spec.color_scores);
  assert.equal(metadataForNft(nft, {PROFILE_NFT_MINT_INCLUDE_PROSE:"true"}).art.form, spec.form);
  assert.equal(meta.attributes.find(t => t.trait_type === "Augmentation").value, spec.hyperstition);
});
test("moving between IPs cannot reset the member's generate limit", async () => {
  const res = { writeHead() {}, end() {} };
  for (let i = 0; i < 6; i++) {
    const req = Object.assign(Readable.from([Buffer.from("{}")]), {
      method: "POST", headers: { "content-type": "application/json" }, socket: { remoteAddress: "192.0.2." + (i + 1) },
    });
    assert.equal(await enforceRoutePolicy(req, new URL("http://localhost/api/profile/nft/generate"), res, { accountId: "fixture-limit" }), i === 5);
  }
});
test("closed pre-burn rows do not offer to finish a move", () => {
  for (const status of ["claim_pending", "claim_signed"]) {
    const rows = (migrationAvailable) => mergeDualChainNftList({ legacyNfts: [{ nftTokenId: "ABC", migrationAvailable }], migrationRecords: [{ nftokenId: "ABC", targetNftId: "target", status }] });
    assert.equal(rows(false)[0].migrationStatus, "not_migrated");
    assert.equal(rows(true)[0].migrationStatus, "migrating");
  }
});
test("an oversized image is terminal at the job boundary", () => {
  const failure = classifyProfileNftGenerationFailure(new Error("profile_nft_image_too_large"));
  assert.equal(failure.code, "profile_nft_image_too_large");
  assert.equal(failure.retryable, false);
});
test("only bounded, complete still PNGs reach composition", async () => {
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128"><circle cx="64" cy="64" r="40"/></svg>');
  const png = await sharp(svg).png().toBuffer();
  for (const input of [svg, await sharp(svg).resize(2049, 128, { fit: "fill" }).png().toBuffer(), png.subarray(0, png.length / 2)]) {
    await assert.rejects(composeProfileNftBadge({ imageBytes: input, artSpec: art }));
  }
});
