// The machine catalogue: the skills (slash commands) and Claude models a machine's CLI found by asking `claude`, sent to the
// board as one sealed document (`machine.catalog`, see sealing.mts) so the browser can complete `/skill` and offer the models.
// It is advice for what a form offers and is never acted on. Everything in it came from a program's output, so every text is
// cleaned before it is sent and shape-checked again when it is opened.
import {
  hasControlCharacter,
  isAgentName,
  isModelName,
  isSafeLane,
  isMachineSettingsVersion,
  isSafeWorkdir,
  isSharedAgentsVersion,
} from './contract.mts';
import { isRecord } from './guards.mts';
import { AUTO_UPDATES } from './machine-settings.mts';

export interface CatalogModel {
  value: string;
  label: string;
  description?: string;
}

export interface CatalogSkill {
  name: string;
  description?: string;
  argumentHint?: string;
}

/** What a machine has of the agents: which version of the board's definitions it applied, and the hash of each agent it has. */
export interface CatalogAgents {
  // The version of the board's agent definitions the machine applied last; null when it applied none.
  version: number | null;
  // `agentHash` of every agent the machine has, wherever it is defined, by name: the browser tells from it who runs what.
  hashes: Record<string, string>;
  // The agents whose definition on the machine an apply moved aside for the board's, while the moved file is kept.
  replaced: string[];
  // Why an agent the machine defines cannot be used, by name (one line each); absent from a CLI before machine settings.
  errors?: Record<string, string>;
}

/** What the machine did with the settings the board holds for it: the version it applies, and why it refused a newer one. */
export interface CatalogSettings {
  // The version of the board's settings the machine applies; null when it applies none (it runs on defaults).
  applied: number | null;
  // Why the machine did not apply the version the board holds, as one clean line.
  error?: string;
}

/**
 * `skills` are those every probed directory has; `dirs[path]` are the skills only that directory has (a path with none is
 * left out). With one probed directory everything is in `skills`. `lanes` are the names of the machine's lanes, for the lane
 * field of the forms; absent from a CLI that predates them.
 */
export interface MachineCatalog {
  claude?: string;
  models: CatalogModel[];
  skills: CatalogSkill[];
  dirs: Record<string, CatalogSkill[]>;
  lanes?: string[];
  // Absent from a CLI before shared agents.
  agents?: CatalogAgents;
  // Absent from a CLI before machine settings.
  settings?: CatalogSettings;
  // The machine's `autoUpdate` policy: a local setting the browser shows read-only. Absent from a CLI before machine settings.
  autoUpdate?: string;
}

export const MAX_CATALOG_MODELS = 50;
export const MAX_CATALOG_SKILLS = 500;
export const MAX_CATALOG_DIRS = 200;
export const MAX_CATALOG_DIR_SKILLS = 200;
export const MAX_CATALOG_LANES = 20;
export const MAX_CATALOG_VERSION_CHARS = 64;
export const MAX_CATALOG_LABEL_CHARS = 64;
export const MAX_CATALOG_DESCRIPTION_CHARS = 200;
export const MAX_CATALOG_HINT_CHARS = 100;
export const MAX_CATALOG_AGENTS = 500;
export const MAX_CATALOG_ERROR_CHARS = 300;

const SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/;

/** A skill name as a user types it after `/`: no spaces, so an MCP prompt entry like `Notion:… (MCP)` is not one. */
export function isSafeSkillName(name: string): boolean {
  return SKILL_NAME.test(name);
}

/** One line of plain text from an untrusted source: control characters gone, whitespace collapsed, cut to `max` characters. */
export function cleanCatalogText(text: string, max: number): string {
  // A control character separates like whitespace does, so `a\u0007b` is not glued into `ab`.
  const line = Array.from(text, (char) => (hasControlCharacter(char) ? ' ' : char))
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
  return Array.from(line).slice(0, max).join('').trim();
}

// What a cleaned text looks like: a non-empty line of at most `max` characters.
function isCatalogText(value: unknown, max: number): value is string {
  if (typeof value !== 'string') return false;
  const length = Array.from(value).length;
  return length >= 1 && length <= max && value === value.trim() && !hasControlCharacter(value);
}

function optionalText(value: unknown, max: number): string | undefined {
  return isCatalogText(value, max) ? value : undefined;
}

function parseSkill(entry: unknown): CatalogSkill | undefined {
  if (!isRecord(entry)) return undefined;
  const { name } = entry;
  if (typeof name !== 'string' || !isSafeSkillName(name)) return undefined;
  const description = optionalText(entry['description'], MAX_CATALOG_DESCRIPTION_CHARS);
  const argumentHint = optionalText(entry['argumentHint'], MAX_CATALOG_HINT_CHARS);
  return {
    name,
    ...(description === undefined ? {} : { description }),
    ...(argumentHint === undefined ? {} : { argumentHint }),
  };
}

function parseModel(entry: unknown): CatalogModel | undefined {
  if (!isRecord(entry)) return undefined;
  const { value } = entry;
  if (typeof value !== 'string' || !isModelName(value)) return undefined;
  const description = optionalText(entry['description'], MAX_CATALOG_DESCRIPTION_CHARS);
  return {
    value,
    label: optionalText(entry['label'], MAX_CATALOG_LABEL_CHARS) ?? value,
    ...(description === undefined ? {} : { description }),
  };
}

function parseLane(entry: unknown): string | undefined {
  return typeof entry === 'string' && isSafeLane(entry) ? entry : undefined;
}

// A list of entries `parse` keeps or drops one by one; undefined when it is not a list or has more than `max` entries.
function parseList<T>(value: unknown, max: number, parse: (entry: unknown) => T | undefined): T[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > max) return undefined;
  const entries: unknown[] = value;
  return entries.flatMap((entry) => parse(entry) ?? []);
}

const isHash = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

// The agents part of a catalogue: undefined when it is absent or not of its shape, which loses only this part.
function parseAgents(value: unknown): CatalogAgents | undefined {
  if (!isRecord(value)) return undefined;
  const { version, hashes, replaced } = value;
  if (version !== null && !isSharedAgentsVersion(version)) return undefined;
  if (!isRecord(hashes) || Object.keys(hashes).length > MAX_CATALOG_AGENTS) return undefined;
  if (!Array.isArray(replaced) || replaced.length > MAX_CATALOG_AGENTS) return undefined;
  const names: unknown[] = replaced;
  const errors = parseAgentErrors(value['errors']);
  return {
    version,
    hashes: Object.fromEntries(
      Object.entries(hashes).flatMap(([name, hash]) => (isAgentName(name) && isHash(hash) ? [[name, hash]] : [])),
    ),
    replaced: names.filter((name): name is string => typeof name === 'string' && isAgentName(name)),
    ...(errors === undefined ? {} : { errors }),
  };
}

// Why each agent cannot be used, by name; entries that are not a name and a clean line are dropped, and an absent list is none.
function parseAgentErrors(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const entries = Object.entries(value)
    .slice(0, MAX_CATALOG_AGENTS)
    .flatMap(([name, reason]) => {
      const text = optionalText(reason, MAX_CATALOG_ERROR_CHARS);
      return isAgentName(name) && text !== undefined ? [[name, text] as const] : [];
    });
  return entries.length === 0 ? undefined : Object.fromEntries(entries);
}

function parseSettings(value: unknown): CatalogSettings | undefined {
  if (!isRecord(value)) return undefined;
  const { applied } = value;
  if (applied !== null && !isMachineSettingsVersion(applied)) return undefined;
  const error = optionalText(value['error'], MAX_CATALOG_ERROR_CHARS);
  return { applied, ...(error === undefined ? {} : { error }) };
}

/**
 * The catalogue in a decoded document, or undefined when it is unreadable: not an object, `models`, `skills` or `dirs` of
 * another shape, or more entries than the caps allow. An entry that is not of its shape (a skill without a safe name, a model
 * without a model name, a path that is not a safe absolute one) is dropped without losing the document, and so is a text that
 * is not a clean one. A missing list is empty and other keys are ignored, so a later CLI can add some.
 */
export function parseMachineCatalog(json: unknown): MachineCatalog | undefined {
  if (!isRecord(json)) return undefined;
  const models = parseList(json['models'], MAX_CATALOG_MODELS, parseModel);
  const skills = parseList(json['skills'], MAX_CATALOG_SKILLS, parseSkill);
  const rawDirs = json['dirs'] ?? {};
  if (models === undefined || skills === undefined || !isRecord(rawDirs)) return undefined;
  const paths = Object.keys(rawDirs);
  if (paths.length > MAX_CATALOG_DIRS) return undefined;
  const dirs: Record<string, CatalogSkill[]> = {};
  for (const path of paths) {
    if (!isSafeWorkdir(path)) continue;
    const list = parseList(rawDirs[path], MAX_CATALOG_DIR_SKILLS, parseSkill);
    if (list === undefined) return undefined;
    if (list.length > 0) dirs[path] = list;
  }
  const lanes = parseList(json['lanes'], MAX_CATALOG_LANES, parseLane);
  if (lanes === undefined) return undefined;
  const claude = optionalText(json['claude'], MAX_CATALOG_VERSION_CHARS);
  const agents = parseAgents(json['agents']);
  const settings = parseSettings(json['settings']);
  const autoUpdate = json['autoUpdate'];
  return {
    ...(claude === undefined ? {} : { claude }),
    models,
    skills,
    dirs,
    ...(lanes.length === 0 ? {} : { lanes }),
    ...(agents === undefined ? {} : { agents }),
    ...(settings === undefined ? {} : { settings }),
    ...(typeof autoUpdate === 'string' && (AUTO_UPDATES as readonly string[]).includes(autoUpdate)
      ? { autoUpdate }
      : {}),
  };
}

/** The one document a catalogue is sealed as, and the bytes its blind index is made of: known fields only, in a fixed order. */
export function machineCatalogJson(catalog: MachineCatalog): string {
  const skill = ({ name, description, argumentHint }: CatalogSkill): CatalogSkill => ({
    name,
    ...(description === undefined ? {} : { description }),
    ...(argumentHint === undefined ? {} : { argumentHint }),
  });
  return JSON.stringify({
    ...(catalog.claude === undefined ? {} : { claude: catalog.claude }),
    models: catalog.models.map(({ value, label, description }) => ({
      value,
      label,
      ...(description === undefined ? {} : { description }),
    })),
    skills: catalog.skills.map(skill),
    dirs: Object.fromEntries(Object.entries(catalog.dirs).map(([path, list]) => [path, list.map(skill)])),
    ...(catalog.lanes === undefined || catalog.lanes.length === 0 ? {} : { lanes: catalog.lanes }),
    ...(catalog.agents === undefined
      ? {}
      : {
          agents: {
            version: catalog.agents.version,
            hashes: Object.fromEntries(
              Object.keys(catalog.agents.hashes)
                .sort()
                .map((name) => [name, catalog.agents?.hashes[name]]),
            ),
            replaced: [...catalog.agents.replaced].sort(),
            ...(catalog.agents.errors === undefined || Object.keys(catalog.agents.errors).length === 0
              ? {}
              : {
                  errors: Object.fromEntries(
                    Object.keys(catalog.agents.errors)
                      .sort()
                      .map((name) => [name, catalog.agents?.errors?.[name]]),
                  ),
                }),
          },
        }),
    ...(catalog.settings === undefined
      ? {}
      : {
          settings: {
            applied: catalog.settings.applied,
            ...(catalog.settings.error === undefined ? {} : { error: catalog.settings.error }),
          },
        }),
    ...(catalog.autoUpdate === undefined ? {} : { autoUpdate: catalog.autoUpdate }),
  });
}

/** What is wrong with a catalogue the board would not take, or undefined; the sender checks before it seals. */
export function catalogProblem(catalog: MachineCatalog): string | undefined {
  if (catalog.models.length > MAX_CATALOG_MODELS) return `more than ${MAX_CATALOG_MODELS} models`;
  if (catalog.skills.length > MAX_CATALOG_SKILLS) return `more than ${MAX_CATALOG_SKILLS} skills`;
  if ((catalog.lanes?.length ?? 0) > MAX_CATALOG_LANES) return `more than ${MAX_CATALOG_LANES} lanes`;
  const paths = Object.keys(catalog.dirs);
  if (paths.length > MAX_CATALOG_DIRS) return `more than ${MAX_CATALOG_DIRS} directories`;
  if (paths.some((path) => (catalog.dirs[path]?.length ?? 0) > MAX_CATALOG_DIR_SKILLS))
    return `a directory with more than ${MAX_CATALOG_DIR_SKILLS} skills`;
  if (catalog.agents !== undefined && Object.keys(catalog.agents.hashes).length > MAX_CATALOG_AGENTS)
    return `more than ${MAX_CATALOG_AGENTS} agents`;
  // What a round trip through the document keeps is what the board will show; anything it would drop is a mistake of the sender.
  const kept = parseMachineCatalog(JSON.parse(machineCatalogJson(catalog)));
  if (kept === undefined || machineCatalogJson(kept) !== machineCatalogJson(catalog)) {
    return 'an entry that is not of its shape: a skill name, a model name, an absolute path or a clean one-line text';
  }
  return undefined;
}
