// Platzhalter beim Laden: graue Karten mit Glanz (wie auf youtube.com und in der Android-App) statt "Lädt …".
// Sie stehen im Hinweistext der Seite (".status") – der wird ohnehin überschrieben, sobald etwas da ist.

const box = (cls) => {
  const e = document.createElement('div');
  e.className = cls;
  return e;
};

/** [n] Platzhalter: 'card' (Video), 'short' (hochkant), 'tw' (Twitch-Karte), 'game' (Kategorie), 'rel' (Empfehlung), 'comment'. */
export function skeletons(kind, n) {
  return Array.from({ length: n }, () => {
    const s = box(`skel skel-${kind}`);
    s.setAttribute('aria-hidden', 'true');
    const text = box('skel-text');
    text.append(box('skel-line'), box('skel-line short'));
    if (kind === 'comment') s.append(box('skel-round'), text);
    else if (kind === 'tw') {
      const row = box('skel-row');
      row.append(box('skel-round'), text);
      s.append(box('skel-thumb'), row);
    } else s.append(box('skel-thumb'), text);
    return s;
  });
}

const GRIDS = { card: 'grid', short: 'grid shorts-grid', tw: 'grid tw-grid', game: 'tw-games', rel: 'skel-list', comment: 'skel-list' };

/** Platzhalter in den Hinweistext [status] legen (Vorleseprogramme hören "Lädt"). */
export function showLoading(status, kind = 'card', n = 12) {
  const grid = box(`${GRIDS[kind]} skel-grid`);
  grid.append(...skeletons(kind, n));
  const label = document.createElement('span');
  label.className = 'sr-only';
  label.textContent = 'Lädt …';
  status.replaceChildren(label, grid);
}
