import {
  ANY_ORIGIN,
  EMBED_ORIGINS_MAX,
  siteOrigin,
  type ChartAccessResponse,
  type Member,
  type ShareLinkSummary,
} from "@livecolab/shared";

// What the Share dialog says about a chart's links and embeds, and how it reads typed sites.

type Access = ChartAccessResponse["access"];

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

/** The working links and embeds that show the chart to people outside the workspace. */
function openToAnyone(links: ShareLinkSummary[]): { total: number; text: string } {
  const open = links.filter((link) => link.status === "active" && link.audience === "public");
  const embeds = open.filter((link) => link.type === "embed").length;
  const urls = open.length - embeds;
  const parts = [
    ...(urls > 0 ? [count(urls, "public link")] : []),
    ...(embeds > 0 ? [count(embeds, "embed")] : []),
  ];
  return { total: open.length, text: parts.join(" and ") };
}

/** Who can see the chart right now, in a sentence or two (DESIGN.md, sharing). */
export function accessSummary(
  access: Access,
  members: Member[],
  links: ShareLinkSummary[],
): string {
  const chosen = members.filter(
    (member) =>
      member.role !== "admin" && access.overrides.some((item) => item.userId === member.userId),
  ).length;
  const inside = !access.restricted
    ? "Every workspace member can see this chart."
    : chosen === 0
      ? "Only admins can see this chart in the workspace."
      : `Only admins and ${count(chosen, "chosen member")} can see this chart in the workspace.`;
  const open = openToAnyone(links);
  const outside =
    open.total === 0
      ? "It has no public links or embeds."
      : `${open.text} ${open.total === 1 ? "shows" : "show"} it to people outside.`;
  return `${inside} ${outside}`;
}

/** Restricting a chart leaves its public links and embeds working (PRD D61); null without any. */
export function restrictionWarning(links: ShareLinkSummary[]): string | null {
  const open = openToAnyone(links);
  if (open.total === 0) return null;
  const [verb, them] = open.total === 1 ? ["works", "it"] : ["work", "them"];
  return `Restricting a chart doesn’t end its public sharing: ${open.text} still ${verb}. Revoke ${them} to stop showing this chart outside the workspace.`;
}

/** Who a link or embed lets in. */
export function audienceText({ type, audience }: Pick<ShareLinkSummary, "type" | "audience">) {
  if (type === "embed") return "Anyone who visits the site can view";
  return audience === "public"
    ? "Anyone with the link can view"
    : "Workspace members who can see this chart";
}

export function sitesText(allowedOrigins: string[]): string {
  if (allowedOrigins.length === 0) return "No sites yet, so no page can show it";
  return allowedOrigins.includes(ANY_ORIGIN) ? "Any website" : allowedOrigins.join(", ");
}

export function dateText(iso: string): string {
  return dateFormat.format(new Date(iso));
}

/** When the link stops, or stopped, working. */
export function endText({ status, expiresAt, revokedAt }: ShareLinkSummary): string {
  if (status === "revoked" && revokedAt !== null) return `Revoked ${dateText(revokedAt)}`;
  if (expiresAt === null) return "Never expires";
  return `${status === "expired" ? "Expired" : "Expires"} ${dateText(expiresAt)}`;
}

/** The sites typed one per line (or separated by commas or spaces), or what is wrong with them. */
export function parseSites(text: string): { sites: string[] } | { error: string } {
  const typed = text.split(/[\s,]+/).filter((entry) => entry !== "");
  if (typed.length === 0) return { error: "Add at least one site." };
  const sites = new Set<string>();
  for (const entry of typed) {
    const origin = siteOrigin(entry);
    if (origin === null) {
      return {
        error: `“${entry}” isn’t a site address. Enter each site like https://example.com, without a path or a wildcard.`,
      };
    }
    sites.add(origin);
  }
  return sites.size > EMBED_ORIGINS_MAX
    ? { error: `Use at most ${EMBED_ORIGINS_MAX} sites.` }
    : { sites: [...sites] };
}
