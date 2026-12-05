// Both public profile surfaces use this projection, including for pre-migration records.
export function displayProfileNft(nft) {
  if (!nft) return null;
  const art = nft.metadataJson?.art;
  return {
    title: nft.title || "",
    imageCid: nft.imageCid || "",
    imageGatewayUrl: nft.imageGatewayUrl || "",
    metadataJson: { art: art ? {
      creature: typeof art.creature === "string" ? art.creature : "",
      creature_level: Number.isInteger(art.creature_level) ? art.creature_level : null,
      hyperstition: Number.isInteger(art.hyperstition) ? art.hyperstition : null,
      momentum: typeof art.momentum === "string" ? art.momentum : "",
      colors: Array.isArray(art.colors) ? art.colors.filter(color => typeof color === "string").slice(0, 2) : [],
    } : null },
  };
}

// Legacy rows can still arrive during a rolling upgrade.
export function withoutProfileNftFace(metadata) {
  if (!metadata?.art || !Object.hasOwn(metadata.art, "face")) return metadata;
  const art = { ...metadata.art };
  delete art.face;
  return { ...metadata, art };
}
