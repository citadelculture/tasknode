import { PROFILE_NFT_CREATURES } from "../../../shared/profile-nft-labels.js";

export function ProfileArtTraits({ nft }) {
  const art = nft?.metadataJson?.art;
  if (!art?.creature) return null;
  const operator = PROFILE_NFT_CREATURES.includes(art.creature);
  return <span style={{ color: "var(--directory-muted, var(--tn-dark-muted, #6b6c64))", display: "block", fontSize: 11, lineHeight: 1.5, marginTop: 4 }} title={`${operator ? "Rank" : "Creature level"} ${art.creature_level} · Momentum: ${art.momentum}`}>
    {art.creature} · {operator ? "Augmentation" : "Hyperstition"} {art.hyperstition}
  </span>;
}
