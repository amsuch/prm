/**
 * Quick Add — turn one line of free text into a person or a place.
 *
 * Each non-empty line is parsed on its own, with no network call, so the
 * preview updates as the user types. Examples:
 *
 *   Jane Doe                                  -> contact
 *   Jane Doe from Acme as CTO, jane@acme.com  -> contact with company/title/email
 *   Sarah, waitress at Joe's Diner            -> person at the place "Joe's Diner"
 *                                                (when that place already exists)
 *   https://linkedin.com/in/janedoe           -> background enrichment job
 *   Joe's Diner (Restaurant), 123 Main St     -> place with category and address
 *   https://maps.app.goo.gl/abc               -> place read from the Maps link
 */

import { supabase } from "@/lib/supabase";
import { sanitizePostgrestValue } from "@/lib/sanitize";
import { createEntity, addPersonToEntity } from "@/lib/entities";
import { isGoogleMapsUrl, parseGoogleMapsUrl } from "@/lib/googleMaps";

export type QuickAddMode = "person" | "place";

export type QuickAddPlaceRef = { id: string; name: string };

export type QuickAddContext = {
  /** What a plain line means: a person or a place. Links override this. */
  mode: QuickAddMode;
  /** Known places, so "at Joe's Diner" can attach a person to that place. */
  places: QuickAddPlaceRef[];
  /** Known place categories, for "(Gym)" style tags. */
  categories: string[];
  /** When set, every person line is added to this place. */
  place?: QuickAddPlaceRef;
};

export type QuickAddPerson = {
  kind: "person";
  key: string;
  firstName: string;
  lastName: string | null;
  company: string | null;
  jobTitle: string | null;
  email: string | null;
  phone: string | null;
  urls: { label: string; url: string }[];
  notes: string | null;
};

export type QuickAddPlacePerson = {
  kind: "place_person";
  key: string;
  place: QuickAddPlaceRef;
  firstName: string;
  lastName: string | null;
  role: string | null;
  notes: string | null;
};

export type QuickAddLinkedIn = {
  kind: "linkedin";
  key: string;
  url: string;
};

export type QuickAddPlace = {
  kind: "place";
  key: string;
  /** Null when the name has to be read from a Maps link at save time. */
  name: string | null;
  category: string | null;
  address: string | null;
  phone: string | null;
  website: string | null;
  notes: string | null;
  mapsUrl: string | null;
};

export type QuickAddItem =
  | QuickAddPerson
  | QuickAddPlacePerson
  | QuickAddLinkedIn
  | QuickAddPlace;

export type QuickAddResult =
  | { status: "added"; item: QuickAddItem; label: string; route: string | null }
  | { status: "failed"; item: QuickAddItem; label: string; error: string };

// ---------------------------------------------------------------------------
// Token helpers
// ---------------------------------------------------------------------------

const EMAIL_RE = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
// Links run to the next space (Maps links contain commas); trailing punctuation is trimmed.
const URL_RE = /(?:https?:\/\/|www\.)\S+|\b(?:[a-z0-9-]+\.)+[a-z]{2,}\/\S*/gi;
const PHONE_RE = /(?:^|[\s,])(\+?\d[\d\s().-]{5,}\d)(?=$|[\s,])/;
const BULLET_RE = /^\s*(?:[-*•]|\d+[.)])\s+/;

function isLinkedInUrl(url: string): boolean {
  return /linkedin\.com\/in\//i.test(url);
}

function withProtocol(url: string): string {
  return /^https?:\/\//i.test(url) ? url : `https://${url}`;
}

function urlLabel(url: string): string {
  const u = url.toLowerCase();
  if (u.includes("linkedin.com")) return "linkedin";
  if (u.includes("twitter.com") || u.includes("x.com/")) return "twitter";
  if (u.includes("github.com")) return "github";
  return "website";
}

function digitCount(s: string): number {
  return (s.match(/\d/g) ?? []).length;
}

/** Pull emails, links and one phone number out of a line. */
function extractTokens(line: string) {
  let rest = line;

  const emails = rest.match(EMAIL_RE) ?? [];
  for (const e of emails) rest = rest.replace(e, " ");

  const urls = (rest.match(URL_RE) ?? []).map((u) => u.replace(/[.,;)]+$/, ""));
  for (const u of urls) rest = rest.replace(u, " ");

  let phone: string | null = null;
  const phoneMatch = rest.match(PHONE_RE);
  if (phoneMatch?.[1] && digitCount(phoneMatch[1]) >= 7) {
    phone = phoneMatch[1].trim();
    rest = rest.replace(phoneMatch[1], " ");
  }

  // Tidy the leftovers: collapse whitespace, drop empty comma segments.
  rest = rest
    .split(",")
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join(", ");

  return { rest, emails, urls, phone };
}

function normalizeName(s: string): string {
  return s
    .toLowerCase()
    .replace(/^the\s+/, "")
    .replace(/[^a-z0-9]/g, "");
}

function findPlace(name: string, places: QuickAddPlaceRef[]): QuickAddPlaceRef | null {
  const target = normalizeName(name);
  if (!target) return null;
  return places.find((p) => normalizeName(p.name) === target) ?? null;
}

/** "jane doe" -> "Jane Doe"; leaves mixed-case input ("McKenzie") alone. */
function tidyCase(s: string): string {
  if (s !== s.toLowerCase()) return s;
  return s.replace(/(^|[\s'-])([a-z])/g, (_, sep: string, ch: string) => sep + ch.toUpperCase());
}

function splitName(full: string): { firstName: string; lastName: string | null } {
  const parts = tidyCase(full.trim()).split(/\s+/).filter(Boolean);
  return {
    firstName: parts[0] ?? "",
    lastName: parts.length > 1 ? parts.slice(1).join(" ") : null,
  };
}

function joinNotes(parts: (string | null | undefined)[]): string | null {
  const kept = parts.map((p) => p?.trim()).filter(Boolean);
  return kept.length > 0 ? kept.join(", ") : null;
}

// ---------------------------------------------------------------------------
// Person parsing
// ---------------------------------------------------------------------------

/**
 * Split "Jane Doe from Acme as CTO" into name / org / title.
 * Accepts "at", "from" or "@" for the org and "as" for the title, in either order.
 */
function parseNameClause(clause: string): { name: string; org: string | null; title: string | null } {
  let m = clause.match(/^(.+?)\s+as\s+(.+?)\s+(?:at|from|@)\s+(.+)$/i);
  if (m) return { name: m[1], title: m[2], org: m[3] };

  m = clause.match(/^(.+?)\s+(?:at|from|@)\s+(.+?)\s+as\s+(.+)$/i);
  if (m) return { name: m[1], org: m[2], title: m[3] };

  m = clause.match(/^(.+?)\s+(?:at|from|@)\s+(.+)$/i);
  if (m) return { name: m[1], org: m[2], title: null };

  m = clause.match(/^(.+?)\s+as\s+(.+)$/i);
  if (m) return { name: m[1], org: null, title: m[2] };

  return { name: clause, org: null, title: null };
}

function parsePerson(
  key: string,
  tokens: ReturnType<typeof extractTokens>,
  ctx: QuickAddContext,
): QuickAddPerson | QuickAddPlacePerson | null {
  const segments = tokens.rest.split(",").map((s) => s.trim()).filter(Boolean);
  if (segments.length === 0) return null;

  const head = parseNameClause(segments[0]);
  let org = head.org?.trim() || null;
  let title = head.title?.trim() || null;
  const plain: string[] = [];

  for (const seg of segments.slice(1)) {
    let m = seg.match(/^(?:at|from|@|works at)\s+(.+)$/i);
    if (m && !org) {
      org = m[1].trim();
      continue;
    }
    m = seg.match(/^as\s+(.+)$/i);
    if (m && !title) {
      title = m[1].trim();
      continue;
    }
    m = seg.match(/^(.+?)\s+(?:at|@)\s+(.+)$/i);
    if (m && !org && !title) {
      title = m[1].trim();
      org = m[2].trim();
      continue;
    }
    plain.push(seg);
  }

  const { firstName, lastName } = splitName(head.name);
  if (!firstName) return null;

  const contactBits = [
    ...tokens.emails,
    tokens.phone,
    ...tokens.urls,
  ].filter(Boolean) as string[];

  // Adding people to a specific place: the first plain segment is their role.
  if (ctx.place) {
    const role = title ?? plain.shift() ?? null;
    const orgNote = org && !findPlace(org, [ctx.place]) ? `at ${org}` : null;
    return {
      kind: "place_person",
      key,
      place: ctx.place,
      firstName,
      lastName,
      role,
      notes: joinNotes([orgNote, ...plain, ...contactBits]),
    };
  }

  // "Sarah, waitress at Joe's Diner": attach to a known place, unless the
  // line carries contact details, which only a full contact can hold.
  const matchedPlace = org ? findPlace(org, ctx.places) : null;
  if (matchedPlace && contactBits.length === 0) {
    return {
      kind: "place_person",
      key,
      place: matchedPlace,
      firstName,
      lastName,
      role: title,
      notes: joinNotes(plain),
    };
  }

  return {
    kind: "person",
    key,
    firstName,
    lastName,
    company: org,
    jobTitle: title,
    email: tokens.emails[0] ?? null,
    phone: tokens.phone,
    urls: tokens.urls
      .filter((u) => !isGoogleMapsUrl(u))
      .map((u) => ({ label: urlLabel(u), url: withProtocol(u) })),
    notes: joinNotes([...plain, ...tokens.emails.slice(1)]),
  };
}

// ---------------------------------------------------------------------------
// Place parsing
// ---------------------------------------------------------------------------

function parsePlace(
  key: string,
  tokens: ReturnType<typeof extractTokens>,
  ctx: QuickAddContext,
  mapsUrl: string | null,
): QuickAddPlace | null {
  let text = tokens.rest;
  let category: string | null = null;

  const canonicalCategory = (raw: string) =>
    ctx.categories.find((c) => c.toLowerCase() === raw.trim().toLowerCase()) ?? tidyCase(raw.trim());

  // "Planet Fitness (Gym)"
  const paren = text.match(/\(([^)]+)\)/);
  if (paren) {
    category = canonicalCategory(paren[1]);
    text = text.replace(paren[0], " ").replace(/\s+/g, " ").trim();
  }

  const segments = text.split(",").map((s) => s.trim()).filter(Boolean);

  // A segment that is exactly a known category: "Planet Fitness, gym"
  if (!category) {
    const idx = segments.findIndex(
      (s, i) => i > 0 && ctx.categories.some((c) => c.toLowerCase() === s.toLowerCase()),
    );
    if (idx > 0) {
      category = canonicalCategory(segments[idx]);
      segments.splice(idx, 1);
    }
  }

  const name = segments[0] ?? null;
  if (!name && !mapsUrl) return null;

  const website = tokens.urls.find((u) => !isGoogleMapsUrl(u) && !isLinkedInUrl(u));

  // With a Maps link the address comes from the link, so extra text is a note.
  const extra = segments.slice(1);
  return {
    kind: "place",
    key,
    name,
    category,
    address: !mapsUrl && extra.length > 0 ? extra.join(", ") : null,
    phone: tokens.phone,
    website: website ? withProtocol(website) : null,
    notes: joinNotes([...(mapsUrl ? extra : []), ...tokens.emails]),
    mapsUrl,
  };
}

// ---------------------------------------------------------------------------
// Public parser
// ---------------------------------------------------------------------------

/** The key an item parsed from this line carries (bullets and spacing removed). */
export function quickAddLineKey(line: string): string {
  return line.replace(BULLET_RE, "").trim();
}

export function parseQuickAddLine(line: string, ctx: QuickAddContext): QuickAddItem | null {
  const cleaned = quickAddLineKey(line);
  if (!cleaned) return null;
  const key = cleaned;

  const tokens = extractTokens(cleaned);

  const mapsUrl = tokens.urls.find((u) => isGoogleMapsUrl(u)) ?? null;
  if (mapsUrl && !ctx.place) {
    return parsePlace(key, tokens, ctx, withProtocol(mapsUrl));
  }

  const linkedIn = tokens.urls.find(isLinkedInUrl);
  if (linkedIn && !tokens.rest && !ctx.place) {
    return { kind: "linkedin", key, url: withProtocol(linkedIn) };
  }

  if (ctx.mode === "place" && !ctx.place) {
    return parsePlace(key, tokens, ctx, null);
  }

  return parsePerson(key, tokens, ctx);
}

/** Parse every non-empty line; identical lines are kept once. */
export function parseQuickAddText(text: string, ctx: QuickAddContext): QuickAddItem[] {
  const seen = new Set<string>();
  const items: QuickAddItem[] = [];
  for (const line of text.split(/\r?\n/)) {
    const item = parseQuickAddLine(line, ctx);
    if (item && !seen.has(item.key)) {
      seen.add(item.key);
      items.push(item);
    }
  }
  return items;
}

export function describeItem(item: QuickAddItem): string {
  switch (item.kind) {
    case "person":
    case "place_person":
      return [item.firstName, item.lastName].filter(Boolean).join(" ");
    case "linkedin":
      return item.url.replace(/^https?:\/\/(www\.)?/, "");
    case "place":
      return item.name ?? "Place from Google Maps link";
  }
}

/** The known place with this name, ignoring case, a leading "the" and punctuation. */
export function findPlaceByName(name: string, places: QuickAddPlaceRef[]): QuickAddPlaceRef | null {
  return findPlace(name, places);
}

/** Duplicate key for a person's full name. */
export function personKey(firstName: string, lastName: string | null): string {
  return `${firstName} ${lastName ?? ""}`.trim().toLowerCase().replace(/\s+/g, " ");
}

// ---------------------------------------------------------------------------
// Duplicate lookup
// ---------------------------------------------------------------------------

/**
 * Return the person keys (see personKey) of contacts that already exist,
 * mapped to the existing contact's id. One query for the whole batch.
 */
export async function findExistingContacts(
  userId: string,
  people: { firstName: string; lastName: string | null }[],
): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const firstNames = [...new Set(people.map((p) => sanitizePostgrestValue(p.firstName)).filter(Boolean))];
  if (firstNames.length === 0) return found;

  const { data, error } = await supabase
    .from("contacts")
    .select("id, first_name, last_name")
    .eq("user_id", userId)
    .eq("is_archived", false)
    .or(firstNames.slice(0, 50).map((f) => `first_name.ilike.${f}`).join(","))
    .limit(500);

  if (error) return found;

  const rows = (data as unknown as { id: string; first_name: string; last_name: string | null }[]) ?? [];
  for (const row of rows) {
    found.set(personKey(row.first_name, row.last_name), row.id);
  }
  return found;
}

// ---------------------------------------------------------------------------
// Saving
// ---------------------------------------------------------------------------

async function savePerson(userId: string, item: QuickAddPerson): Promise<string> {
  const { data, error } = await supabase
    .from("contacts")
    .insert({
      user_id: userId,
      first_name: item.firstName,
      last_name: item.lastName,
      company: item.company,
      job_title: item.jobTitle,
      notes: item.notes,
      source: "quick_add",
    })
    .select("id")
    .single();
  if (error) throw error;
  const contactId = (data as unknown as { id: string }).id;

  if (item.email) {
    const { error: e } = await supabase
      .from("contact_emails")
      .insert({ contact_id: contactId, email: item.email, label: "personal", is_primary: true });
    if (e) throw e;
  }
  if (item.phone) {
    const { error: e } = await supabase
      .from("contact_phones")
      .insert({ contact_id: contactId, phone: item.phone, label: "mobile", is_primary: true });
    if (e) throw e;
  }
  if (item.urls.length > 0) {
    const { error: e } = await supabase
      .from("contact_urls")
      .insert(item.urls.map((u) => ({ contact_id: contactId, label: u.label, url: u.url })));
    if (e) throw e;
  }
  return contactId;
}

async function savePlace(userId: string, item: QuickAddPlace): Promise<{ id: string; name: string }> {
  let { name, address } = item;
  if (item.mapsUrl) {
    const fromMap = await parseGoogleMapsUrl(item.mapsUrl);
    name = name ?? fromMap?.name ?? null;
    address = address ?? fromMap?.address ?? null;
  }
  if (!name) {
    throw new Error("Couldn't read the place name from this link. Type the name before the link.");
  }
  const entity = await createEntity(userId, {
    name,
    category: item.category,
    address,
    phone: item.phone,
    website: item.website,
    notes: item.notes,
  });
  return { id: entity.id, name: entity.name };
}

/**
 * Save a batch. LinkedIn links go into the server-side enrichment queue in one
 * insert; everything else is saved one by one so a bad line doesn't sink the rest.
 */
export async function saveQuickAddItems(
  userId: string,
  items: QuickAddItem[],
): Promise<QuickAddResult[]> {
  const results: QuickAddResult[] = [];

  const linkedIn = items.filter((i): i is QuickAddLinkedIn => i.kind === "linkedin");
  if (linkedIn.length > 0) {
    const { error } = await supabase
      .from("enrichment_queue" as never)
      .insert(
        linkedIn.map((i) => ({
          user_id: userId,
          identifier: i.url,
          type: "linkedin",
          status: "pending",
        })) as never,
      );
    for (const item of linkedIn) {
      results.push(
        error
          ? { status: "failed", item, label: describeItem(item), error: error.message }
          : { status: "added", item, label: describeItem(item), route: null },
      );
    }
  }

  for (const item of items) {
    if (item.kind === "linkedin") continue;
    const label = describeItem(item);
    try {
      if (item.kind === "person") {
        const id = await savePerson(userId, item);
        results.push({ status: "added", item, label, route: `/contact/${id}` });
      } else if (item.kind === "place_person") {
        await addPersonToEntity(item.place.id, userId, {
          first_name: item.firstName,
          last_name: item.lastName,
          role: item.role,
          notes: item.notes,
        });
        results.push({ status: "added", item, label, route: `/entity/${item.place.id}` });
      } else {
        const saved = await savePlace(userId, item);
        results.push({ status: "added", item, label: saved.name, route: `/entity/${saved.id}` });
      }
    } catch (err) {
      results.push({
        status: "failed",
        item,
        label,
        error: err instanceof Error ? err.message : "Failed to save",
      });
    }
  }

  return results;
}
