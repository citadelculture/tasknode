import { noFace, enclosedFaceInstruction, faceDescription, featureDescription, featureInstruction, paletteDirection } from "./profile-nft-art-directions.js";
import tlds from "tlds" with { type: "json" };
import { isIP } from "node:net";
import { isAsciiDigit, isAsciiLetter, isIdentifierChar, isHex, textTokens, isDecimalDigits, trimCharacters } from "../shared/text-protocol.js";
import { hasPrivateLiterals } from "./inference-text.js";
import { PROFILE_NFT_COLORS, PROFILE_NFT_RANK_GEAR, PROFILE_NFT_FACES, PROFILE_NFT_FEATURES } from "../shared/profile-nft-art.js";
import { loadPrompt } from "./prompt-registry.js";

const hostSuffixes = new Set([...tlds, "local", "internal", "test", "example", "localhost", "invalid", "onion"]);
const base58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const currencies = new Set(["pft", "usd", "usdc", "usdt", "eur", "gbp", "jpy", "btc", "eth", "xrp", "sol", "cad", "chf", "dollars", "euros", "pounds"]);
const scales = new Set(["k", "m", "b", "million", "billion", "thousand"]);
const letter = char => char.toLowerCase() !== char.toUpperCase();
const words = text => textTokens(text.normalize("NFKC"), char => letter(char) || isAsciiDigit(char)).map(token => token.value);

// Checked-in, source-independent replacements. The renderer also gets the fixed gear,
// face and palette independently of these five fields.
export const profileNftSafeVisuals = {
  form: "A steel housing follows the contour of the head.",
  pose: "The figure faces slightly to one side.",
  details: "A narrow rim frames the visor.",
  environment: "The figure stands alone on transparency.",
  ink: "Flat grey plates surround a single accent light.",
};

function address(token) {
  const lower = token.toLowerCase();
  if (lower.length === 42 && lower.startsWith("pf") && isHex(lower.slice(2))) return true;
  if (["bc1", "tb1", "npub1", "nsec1", "pf1"].some(prefix => lower.startsWith(prefix)) && token.length >= 25) return true;
  if (["lnbc", "lntb", "lnbcrt"].some(prefix => lower.startsWith(prefix) && lower.indexOf("1", prefix.length) >= 0) && token.length >= 25) return true;
  if (![...token].every(char => base58.includes(char))) return false;
  if ("r13".includes(token[0]) && token.length >= 25 && token.length <= 35) return true;
  return token.length >= 32 && token.length <= 55 && [...token].some(isAsciiDigit);
}

// A missing space can join two art clauses into a valid DNS name. Only split
// vocabulary-backed prose with context on both sides. Normalize the public
// copy too, so even an ambiguous spelling cannot publish a working hostname.
const materials = new Set(["armor", "plate", "plates", "visor", "steel", "metal", "collar", "rim", "lens", "housing"]);
const sentenceStarts = new Set(["Black", "White", "In", "It", "The"]);
function* joinedArtClauses(text) {
  if (!text.includes(".")) return;
  const tokens = textTokens(text, c => c.trim() !== "");
  for (let i = 1; i + 1 < tokens.length; i++) {
    const token = tokens[i];
    const labels = token.value.split(".");
    if (labels.length !== 2 || !materials.has(labels[0]) || !sentenceStarts.has(labels[1])) continue;
    const before = tokens[i-1].value.toLowerCase();
    const after = trimCharacters(tokens[i+1].value.toLowerCase(), ".,;:!");
    if (!vocabulary.has(before) || !(vocabulary.has(after) || (after.endsWith("s") && vocabulary.has(after.slice(0,-1))))) continue;
    if (text.slice(tokens[i-1].end, tokens[i+1].start).includes("\n")) continue;
    yield { host: token.value.toLowerCase(), at: token.start + labels[0].length + 1 };
  }
}

export function profileNftSentenceSpacing(text) {
  let output = "", cursor = 0;
  for (const { at } of joinedArtClauses(text)) {
    output += text.slice(cursor, at) + " ";
    cursor = at;
  }
  return output + text.slice(cursor);
}

function networkOrFileLiteral(text) {
  for (const { value } of textTokens(text, c => isIdentifierChar(c) || "./\\:~".includes(c))) {
    const token = trimCharacters(value, ".", { start: false });
    if (token.startsWith("/") || token.startsWith("~/") || token.includes("\\") || token.split("/").length > 2) return true;
    const host = token.split("/")[0];
    const name = host.split(":")[0];
    if (isIP(host) || isIP(name) || (name.toLowerCase() === "localhost" && isDecimalDigits(host.slice(10)))) return true;
    const labels = name.split(".");
    const suffix = labels.at(-1).toLowerCase();
    // A DNS suffix distinguishes domain names from two prose sentences with a missing space.
    if (labels.length > 1 && labels[0] && hostSuffixes.has(suffix)) return true;
  }
  return false;
}

function numericLiteral(text) {
  for (const { value } of textTokens(text, c => isAsciiDigit(c) || c === "-")) {
    const parts = value.split("-");
    if (parts.every(isDecimalDigits) && ["4,2,2","3,2,4"].includes(parts.map(p => p.length).join(","))) return true;
  }
  for (const {value} of textTokens(text, c => isAsciiDigit(c) || "+()- ".includes(c))) {
    const digits = [...value].filter(isAsciiDigit).length;
    if (digits >= 10) return true;
  }
  return false;
}

export function hasProfileNftPrivateLiteral(value) {
  const text = profileNftSentenceSpacing(value).normalize("NFKC");
  if (hasPrivateLiterals(text) || networkOrFileLiteral(text) || numericLiteral(text)) return true;
  if (textTokens(text, char => isAsciiLetter(char) || isAsciiDigit(char)).some(({value}) => address(value))) return true;
  const currencySymbols = "$£€¥₹₿";
  for (const { start, end } of textTokens(text, isAsciiDigit)) {
    const before = text.slice(0, start).trimEnd();
    const after = text.slice(end).trimStart();
    if ((before && currencySymbols.includes(before.at(-1))) || (after && currencySymbols.includes(after[0]))) return true;
  }
  for (const { value: word, start, end } of textTokens(text.toLowerCase(), isAsciiLetter)) {
    // Explicit units in visual prose distinguish physical size and resolution
    // from an unqualified financial amount. Currency suffixes still match below.
    const following = (word === "m" || word === "k") ? words(text.slice(end).split("\n", 1)[0].toLowerCase())[0] : "";
    const dimension = word === "m" && ["tall", "wide", "long", "high", "deep"].includes(following);
    const resolution = word === "k" && ["sharp", "pixel", "pixels", "resolution", "display"].includes(following);
    if (isAsciiDigit(text[start-1]) && !dimension && !resolution && (scales.has(word) || [...currencies].some(currency => word.endsWith(currency) && scales.has(word.slice(0, -currency.length))))) return true;
    if (!currencies.has(word)) continue;
    let prefix = text.slice(0, start).trimEnd().toLowerCase();
    const scale = textTokens(prefix, isAsciiLetter).at(-1);
    if (scale?.end === prefix.length && scales.has(scale.value)) prefix = prefix.slice(0, scale.start).trimEnd();
    if (isAsciiDigit(prefix.at(-1)) || isAsciiDigit(text.slice(end).trimStart()[0])) return true;
  }
  return false;
}

function phrases(tokens) {
  const result = new Set();
  for (let i = 0; i < tokens.length; i++) {
    for (let n = 1; n <= 4 && i + n <= tokens.length; n++) {
      if (tokens[i+n-1] === null) break; // Trusted field boundary.
      result.add(tokens.slice(i, i+n).join(" ").toLowerCase());
    }
  }
  return result;
}

const artPrompts = [loadPrompt("profile/operator_badge_spec_v1.md"), loadPrompt("profile/operator_badge_image_v1.md")];
const softwareLines = new Set([...PROFILE_NFT_RANK_GEAR, ...Object.values(profileNftSafeVisuals), noFace, enclosedFaceInstruction, ...artPrompts]);
for (const family of PROFILE_NFT_FEATURES.family) for (const side of PROFILE_NFT_FEATURES.side) {
  const feature = featureDescription(family, side);
  softwareLines.add(feature);
  softwareLines.add(featureInstruction(feature));
}
for (const disc of PROFILE_NFT_COLORS) for (const light of PROFILE_NFT_COLORS) softwareLines.add(paletteDirection([disc, light]));
const { who, age, skin, build, hair } = PROFILE_NFT_FACES;
for (const w of who) for (const a of age) for (const s of skin) for (const b of build) for (const h of hair) {
  softwareLines.add("where skin shows, " + faceDescription(w, a, s, b, h));
}
// Exempt only complete supplied sequences, never an arbitrary combination of art words.
const vocabulary = new Set([...softwareLines].flatMap(text => [...phrases(words(text)), ...textTokens(text.toLowerCase()).map(token => token.value)]));

const trustedFields = new Set(Array.from(softwareLines, line => line.toLowerCase()));
const promptText = artPrompts.map(prompt => prompt.toLowerCase());
const functionWords = new Set(["a", "an", "and", "as", "at", "by", "for", "from", "in", "is", "of", "on", "or", "the", "to", "with"]);

export function hasProfileNftSourceOverlap(fields, tasks) {
  // Authored fields cannot disclose task text, or complete a phrase from an
  // adjacent field. A boundary also prevents matching across a replacement.
  const reviewed = fields.map(field => {
    const text = field.normalize("NFKC").toLowerCase().trim();
    return trustedFields.has(text) || promptText.some(prompt => prompt.includes(text)) ? null : text;
  });
  const visual = phrases(reviewed.flatMap(field => field === null ? [null] : words(field)));
  const identifiers = new Set(reviewed.filter(field => field !== null).flatMap(field =>
    textTokens(field).map(token => token.value)));
  const ambiguousHosts = new Set(fields.flatMap(field => Array.from(joinedArtClauses(field), match => match.host)));
  const copied = phrase => visual.has(phrase) && !vocabulary.has(phrase);
  const capitalized = word => word[0] !== word[0].toLowerCase();
  for (const task of tasks) {
    for (const source of [task.title || "", task.description || ""]) {
      const text = source.normalize("NFKC");
      if (ambiguousHosts.size && textTokens(text.toLowerCase(), c => isIdentifierChar(c) || c === ".")
        .some(({value}) => ambiguousHosts.has(trimCharacters(value, ".")))) return true;
      const tokens = textTokens(text, c => letter(c) || isAsciiDigit(c));
      for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];
        const word = token.value.toLowerCase();
        for (const length of [3, 4]) {
          if (i + 1 < length) continue;
          const span = tokens.slice(i+1-length, i+1).map(t => t.value.toLowerCase());
          if (!copied(span.join(" "))) continue;
          // Articles and conjunctions around one supplied art word ("the collar
          // and") carry no more identity than that word alone.
          const content = span.filter(term => !functionWords.has(term));
          if (content.length >= 2 || content.some(term => !vocabulary.has(term))) return true;
        }
        if (!i) continue;
        const prev = tokens[i-1];
        const gap = text.slice(prev.end, token.start);
        if (gap.trim() || gap.includes("\n")) continue;
        const previous = prev.value.toLowerCase();
        const pair = previous + " " + word;
        if (capitalized(prev.value) && capitalized(token.value) && (copied(pair) || copied(pair + "s"))) return true;
        if (!vocabulary.has(previous) && !vocabulary.has(word) && !functionWords.has(previous) && !functionWords.has(word) && copied(pair)) return true;
      }
      for (const { value: token } of textTokens(text.toLowerCase())) {
        if (!vocabulary.has(token) && identifiers.has(token) && (token.includes("_") || [...token].some(isAsciiDigit)) && token.length >= 3) return true;
      }
    }
  }
  return false;
}
