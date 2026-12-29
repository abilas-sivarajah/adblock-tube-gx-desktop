// Tonspuren (YouTube: Original und Synchronfassungen). Shaka führt jede Bildstufe mit jeder Sprache als eigene Variante
// – wer nur nach der Höhe auswählt, landet leicht bei einer anderen Sprache.

const roles = (t) => [...(t.audioRoles ?? t.roles ?? [])].sort().join();

/** Gehören zwei Spuren (Varianten oder Tonspuren von Shaka) zur selben Fassung? Codec und Bitrate zählen nicht. */
export function sameAudio(a, b) {
  return a.language === b.language && (a.label ?? '') === (b.label ?? '') && roles(a) === roles(b);
}

/**
 * Variante für eine feste Qualität: genau diese Höhe, dieselbe Tonspur wie [audio], davon die beste Bitrate.
 * Früher nur nach Bitrate: Die einer Synchronfassung ist oft ein paar Bit höher als die des Originals – mit der
 * Qualität wechselte dann auch die Sprache.
 */
export function variantFor(variants, height, audio) {
  const fits = variants.filter((v) => v.height === height).sort((a, b) => b.bandwidth - a.bandwidth);
  return (audio && fits.find((v) => sameAudio(v, audio))) ?? fits[0] ?? null;
}

/** Originalton in der Liste von Shaka. [want]: das Original laut YouTube ({ label, lang }), fehlt bei Livestreams (HLS). */
export function originalTrack(list, want) {
  if (!want) return list.find((t) => /\boriginal\b/i.test(t.label ?? '')) ?? null;
  return list.find((t) => t.label === want.label) ?? list.find((t) => t.roles?.includes('main') && (!want.lang || t.language === want.lang)) ?? null;
}

/** Gewählte Spur nach dem erneuten Laden desselben Videos wiederfinden – der Name kann je nach Zugang anders lauten. */
export function sameChoice(list, choice) {
  return list.find((t) => sameAudio(t, choice)) ?? list.find((t) => t.language === choice.language && roles(t) === roles(choice)) ?? null;
}
