// Both prompt construction and the source-overlap check use these software-authored directions.
export const noFace = "none. No skin, eyes, nose or mouth anywhere; the head is entirely machine";
export const enclosedFaceInstruction = "Draw a fully enclosed machine head with no visible skin or human facial features, at every rank and augmentation. The form field must agree.";

export function faceDescription(who, age, skin, build, hair) {
  return `${who}, ${age}, ${skin} skin, ${build}, with ${hair}`;
}

export function featureDescription(family, side) {
  return `${family}, on ${side}`;
}

export function featureInstruction(feature) {
  return `SIGNATURE FEATURE ASSIGNED BY SOFTWARE (not from the evidence, not negotiable): ${feature}. The form field must describe exactly this feature on exactly this side, and may fit only its proportions and surface to the kind of completed work.`;
}

export function paletteDirection([disc, accent]) {
  const light = accent === "black" ? "black: the light is dead, a lens or slit of pure flat black with a thin pale rim, not glowing" : accent;
  return `COLORS: first (added by software, do not draw it) ${disc}; second (the one light on the figure) ${light}.`;
}
