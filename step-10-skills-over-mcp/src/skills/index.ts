// Skills over MCP (step 10): the shared skills from skills/ plus the caller's
// company's own playbook, served with the SDK's Skills extension.
//
// What the SDK's SkillsExtension does for us: it registers skills/list and
// skills/get, serves skill files through resources/read (a skill:// resource
// template), declares the io.modelcontextprotocol/skills capability, checks
// every entry we return against the spec (name, description, digests) and adds
// ttlMs and cacheScope to each result.
//
// What we still decide, here:
//   * WHICH skills this caller sees: every company gets the shared skills, and
//     only the caller's own company gets its playbook, built from the tenant
//     context (the verified token), never from a URI or any other input;
//   * the CACHE SCOPE: private, with no time to live. skills/list and the
//     playbook's contents depend on who is asking, so no shared cache may
//     hand one company's answer to another (book lesson 20.11).
import { ProtocolError, ProtocolErrorCode, type McpServer } from "@modelcontextprotocol/server";
import { skillEntry, SkillsExtension, type Skill, type SkillSource } from "@modelcontextprotocol/server/ext/skills";
import { safeErrorSummary, type Database, type TenantContext } from "../db/client";
import { SHARED_SKILL_FILES } from "./files.generated";
import { PLAYBOOK_SKILL_NAME, renderPlaybookSkill, type Playbook } from "./playbook";
import { loadPlaybook } from "./playbook-store";

// Every skill this server serves lives under this URI, e.g.
// skill://stockroom/monthly-sales-review/SKILL.md. The playbook has the SAME
// URI for every company (skill://stockroom/company-playbook/SKILL.md) and
// different content, which is why its results must be cached privately.
export const SKILLS_BASE_URI = "skill://stockroom/";
const PLAYBOOK_URI = `${SKILLS_BASE_URI}${PLAYBOOK_SKILL_NAME}/SKILL.md`;
const CACHE_HINT = { ttlMs: 0, cacheScope: "private" } as const;

// The shared skills' entries (file digests and sizes) are the same for every
// caller and every request: fixed text bundled at build time. Computing them
// once per Worker instance holds no request data, so it is safe here.
let sharedEntries: Promise<Skill[]> | undefined;
function sharedSkills(): Promise<Skill[]> {
  sharedEntries ??= Promise.all(
    Object.entries(SHARED_SKILL_FILES).map(([name, files]) => skillEntry(name, files, { baseUri: SKILLS_BASE_URI })),
  );
  return sharedEntries;
}

// The shared skill file at `uri`, if there is one.
function sharedFile(uri: string): string | undefined {
  if (!uri.startsWith(SKILLS_BASE_URI)) return undefined;
  const [name, ...rest] = uri.slice(SKILLS_BASE_URI.length).split("/");
  const files = name === undefined ? undefined : SHARED_SKILL_FILES[name];
  return files === undefined ? undefined : files[rest.join("/")];
}

async function playbookEntry(text: string): Promise<Skill> {
  return skillEntry(PLAYBOOK_SKILL_NAME, { "SKILL.md": text }, { baseUri: SKILLS_BASE_URI });
}

// Serves the skills on this request's server, for this request's caller.
export function registerSkills(server: McpServer, db: Database, ctx: TenantContext): void {
  // One database read per request at most, however many skills methods it
  // carries (each request gets its own server, so nothing outlives it).
  let playbook: Promise<Playbook | null> | undefined;
  const ownPlaybook = () => (playbook ??= loadPlaybook(db, ctx));

  // For skills/get and resources/read, a failure is an error the client
  // shows; it says nothing about the database beyond "try again".
  const playbookOrFail = async (): Promise<Playbook | null> => {
    try {
      return await ownPlaybook();
    } catch (error) {
      console.error("couldn't read the company playbook:", safeErrorSummary(error), { orgId: ctx.orgId, requestId: ctx.requestId });
      throw new ProtocolError(ProtocolErrorCode.InternalError, "Couldn't read your company's playbook: the sales database didn't respond. Try again in a moment.");
    }
  };

  const source: SkillSource = {
    async list() {
      const skills = [...(await sharedSkills())];
      // A database failure still lists the shared skills: the review can run
      // without targets, and get_company_playbook reports the failure.
      try {
        const own = await ownPlaybook();
        if (own !== null) skills.push(await playbookEntry(renderPlaybookSkill(own)));
      } catch (error) {
        console.error("company playbook left out of skills/list:", safeErrorSummary(error), { orgId: ctx.orgId, requestId: ctx.requestId });
      }
      return { skills };
    },

    async get(uri) {
      if (uri === PLAYBOOK_URI) {
        const own = await playbookOrFail();
        return own === null ? undefined : playbookEntry(renderPlaybookSkill(own));
      }
      return (await sharedSkills()).find((skill) => skill.uri === uri);
    },

    async read(uri) {
      if (uri === PLAYBOOK_URI) {
        const own = await playbookOrFail();
        return own === null ? undefined : { text: renderPlaybookSkill(own), mimeType: "text/markdown" };
      }
      const text = sharedFile(uri);
      return text === undefined ? undefined : { text, mimeType: uri.endsWith(".md") ? "text/markdown" : "text/plain" };
    },
  };

  new SkillsExtension({ source, baseUri: SKILLS_BASE_URI, cacheHint: CACHE_HINT, strict: true }).attach(server);
}
