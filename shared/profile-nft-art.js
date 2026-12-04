export const PROFILE_NFT_TITLE = "Profile Pic NFT";
export const PROFILE_NFT_CREATURES = Object.freeze([
  "Civilian", "Recruit", "Trooper", "Shock Trooper", "Heavy", "Endurance Unit",
  "Overwatch", "Architect", "Commander", "Replicator", "Legion", "Sovereign",
]);
export const PROFILE_NFT_ART_VERSION = "pft-operator-v1";
// OpenAI Images model for the isolated renderer. GPT Image 2.5 Sunburst
// (2026-09-08) is the premium/edit-precision variant; Flare is the fast one.
export const PROFILE_NFT_IMAGE_MODEL = "gpt-image-2.5-sunburst";
export const PROFILE_NFT_COLORS = Object.freeze(["red", "green", "black", "blue", "white"]);
export const PROFILE_NFT_MOMENTUM = Object.freeze(["still", "building", "rapid", "relentless"]);

// The badge is finished in code (server/profile-nft-badge.js), so every member's
// picture shares one grid, one palette and one frame. The five member colors
// are the brand colors; the figure palette is neutral so only they carry hue.
export const PROFILE_NFT_BADGE = Object.freeze({
  grid: 64, scale: 16,
  // The figure is drawn at this fraction of the rendered size so the disc shows around the head.
  fit: 0.86,
  // Fewest 64-grid cells of the second color on the figure for the light to count as drawn.
  minLight: 2,
  colors: Object.freeze({ red: "#e0161b", green: "#1f9e33", black: "#08080a", blue: "#0b5cff", white: "#efefe9" }),
  // A black disc is drawn dark grey with a paler rim so it can be seen on a dark page; a white disc is toned down so it does not glare.
  // greys and skin are used to sort the drawing's pixels when it is measured; the drawing itself keeps its own colors.
  discs: Object.freeze({ black: "#1d1f24", white: "#d9d9d1" }),
  greys: Object.freeze(["#08080a", "#1d1f24", "#33363d", "#4d5159", "#767b85", "#a4a9b2", "#d6d9dd"]),
  skin: Object.freeze(["#3d2a22", "#6b4634", "#9a6a4c", "#c4946e", "#e3bd98"]),
  frame: "#08080a", dim: "#1d1f24",
});

// Gear is fixed per rank here, not written afresh by a model for each member,
// so a rank looks the same on everyone and members differ by face, feature and color.
export const PROFILE_NFT_RANK_GEAR = Object.freeze([
  "plain everyday collar and jacket, bare head",
  "plain dark fatigues with a low collar, bare head, one small implant stud at the temple",
  "segmented shoulder armor and a chest plate, bare head",
  "heavy shoulder armor, an armored collar and an open-face helmet shell",
  "massive uneven shoulder armor, one shoulder twice the size of the other, bare head",
  "massive shoulder armor with two thick life-support hoses running into the collar",
  "shoulder armor and one small drone hovering close beside the head",
  "no armor: a dark coat with a very high stiff collar",
  "a long coat over armor, a tall rigid collar and a crown-like sensor band across the brow",
  "a commander's high collar, with two smaller identical copies of the same head behind the shoulders",
  "a machine torso with five jointed arms fanning out behind the head",
  "a smooth faceless black helm with a pale steel rim, a plain high mantle, and a halo of seven small round nodes in an arc around the head; the nodes are this rank's light",
]);
// The fictional face is drawn from a keyed hash of the account (or, without the server secret, of the art spec):
// never from anything about the person, so the collection is varied without profiling anyone.
export const PROFILE_NFT_FACES = Object.freeze({
  who: ["a man", "a woman"],
  age: ["young", "middle-aged", "old"],
  skin: ["deep brown", "brown", "olive", "tan", "pale", "ashen"],
  build: ["gaunt", "heavy-jawed", "narrow", "broad"],
  hair: ["a shaved head", "a buzz cut", "a short crop", "slicked-back hair", "a single strip of hair", "tight braids tied back", "long hair tied back", "a bald, scarred scalp"],
});

// One feature family and one side per member, assigned from a keyed hash of the account,
// never from the evidence. Left to the model, every builder got the same boxy
// housing on the same side; the model now only fits the assigned family to the work.
export const PROFILE_NFT_FEATURES = Object.freeze({
  side: ["the viewer's left", "the viewer's right"],
  family: [
    "a single tall blade-like cooling fin rising from the skull",
    "a large round lens housing standing out from the temple",
    "a thin antenna mast with a small flat dish at its top",
    "a thick bundle of cables leaving the back of the skull and looping to the shoulder",
    "a stack of three horizontal vent slats standing out from the side of the head",
    "a heavy angular jaw guard that juts forward past the chin",
    "a curved horn-like sensor prong sweeping back from above the ear",
    "a half-mask respirator with one canister standing out from the cheek",
    "a raised crest ridge running front to back over the skull, set off-centre",
    "a wide flat ear-plate, like a shield, standing clear of the head",
    "two short stub aerials of unequal height above the temple",
    "a ribbed hose arcing from the temple over the ear and into the collar",
  ],
});
// The reviewer judges the picture the model drew, before software reduces it and adds the frame:
// that is the picture the prompt describes. The badge is made from it by fixed code and adds nothing a reviewer could object to.
export const PROFILE_NFT_RENDER_REVIEW_NOTE = "\n\nThe picture was rendered on a transparent background on purpose; an empty or checkered background is correct. The first color named in the specification is added later by software and is correctly absent from this picture.";

// The model scores a member on all five colors; code picks the two where the member stands
// furthest above the community's average. A color that describes nearly everyone's work
// (most Task Node work is building) therefore marks nobody, and colors show what is unusual.
// PROVISIONAL: the mean of eight real members scored on 2026-12-04. Every public art spec stores its
// color_scores, so the baseline should be recomputed from the stored population once enough exist.
export const PROFILE_NFT_COLOR_BASELINE = Object.freeze({ red: 80, green: 89, black: 32, blue: 80, white: 78 });
export function profileNftColors(scores, baseline = PROFILE_NFT_COLOR_BASELINE) {
  return [...PROFILE_NFT_COLORS]
    .map((color) => ({ color, above: scores[color] - (baseline[color] || 0), raw: scores[color] }))
    .sort((a, b) => b.above - a.above || b.raw - a.raw || PROFILE_NFT_COLORS.indexOf(a.color) - PROFILE_NFT_COLORS.indexOf(b.color))
    .slice(0, 2).map((entry) => entry.color);
}

// A member may choose how their fictional face is drawn. No choice means the keyed hash decides.
// "none" draws a faceless machine head. The choice is stored in the public art spec and reused for later portraits.
export const PROFILE_NFT_FACE_CHOICES = Object.freeze(["man", "woman", "none"]);
export const profileNftFaceChoice = (value) => (PROFILE_NFT_FACE_CHOICES.includes(value) ? value : "");
