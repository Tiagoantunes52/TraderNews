// Does a piece of text name this company?
//
// Yahoo's RSS feed answers for tickers it has no news for with whatever it likes: for
// NVG.LS (The Navigator Company) it served Novartis stories, 0 of 20 about Navigator, and
// they were scored as Navigator's sentiment on about 25 days (2026-09 → 2026-12). SEM.LS,
// SON.LS, COR.LS, IBS.LS and NTGY.MC get the same treatment. A ticker-keyed feed therefore
// can't be trusted on its own for non-US listings; the text has to name the company.

/** Legal forms, articles and words that never identify a company by themselves. */
const DROPPED = new Set([
  "the", "company", "group", "holding", "holdings", "sgps", "sa", "ag", "se", "plc", "nv", "spa",
  "pref", "de", "di", "do", "of", "and", "banco", "koninklijke", "assicurazioni", "davide",
]);

/** First words shared by many companies: these need the next word to mean anything. */
const AMBIGUOUS = new Set([
  "air", "american", "be", "british", "comercial", "credit", "deutsche", "industria", "london",
  "merck", "national", "poste", "red", "rio", "societe", "telecom",
]);

/** Lower-case words, accents and apostrophes removed: "L'Oréal" → "loreal", "E.ON" → "eon". */
function words(text: string): string[] {
  return text
    .replace(/&#39;|&apos;|&rsquo;/g, "'")
    .normalize("NFD")
    .replace(/[\u0300-\u036f'’.]/g, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/**
 * The phrases that identify a stored company name: the name itself, plus a parenthetical
 * alias ("… (Inditex)") and the part before a dash ("EDP — Energias de Portugal").
 */
export function companyPhrases(name: string): string[] {
  const aliases = [...name.matchAll(/\(([^)]*)\)/g)].map((m) => m[1]);
  const main = name.replace(/\([^)]*\)/g, " ").split(/\s[—–]\s/)[0];
  const phrases = [main, ...aliases].map((part) => {
    const kept = words(part).filter((w) => !DROPPED.has(w));
    return kept.slice(0, AMBIGUOUS.has(kept[0]) ? 2 : 1).join(" ");
  });
  return [...new Set(phrases.filter((p) => p.length >= 2))];
}

/** True when `text` contains the company's name as whole words. */
export function mentionsCompany(text: string, name: string): boolean {
  const haystack = ` ${words(text).join(" ")} `;
  return companyPhrases(name).some((p) => haystack.includes(` ${p} `));
}
