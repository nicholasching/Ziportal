import { randomUUID } from 'node:crypto';
import { suiteScripts } from '../policy/execution.js';
import type { Project, Proposal, Recipe } from '../policy/index.js';
import { scriptDigest, validateRecipe } from '../policy/recipe.js';
import { compare } from '../policy/rules.js';
import { ProtocolError } from '../queue/index.js';
import { sha256 } from '../storage/manifest.js';
import type { Portal } from './portal.js';
import { checkoutCommands } from './script-review.js';
import { atomic } from './state.js';

export interface ReviewIndex {
  grant: string;
  ids: string[];
}

export interface ReviewRequest {
  proposalId: string;
  version: number;
  grant: string;
}

export interface ProposedRecipe {
  id: string;
  projectId: string;
  baseVersion: number;
  recipe: Recipe;
}

const key = (id: string) => 'remote-approvals.' + id;
const uuid = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value);

export function validIndex(value: ReviewIndex) {
  return (
    uuid(value?.grant) &&
    Array.isArray(value.ids) &&
    value.ids.every(uuid) &&
    new Set(value.ids).size === value.ids.length
  );
}

/** Bind the decision to the exact revision displayed on this particular pairing. */
export function reviewDigest(worker: string, grant: string, proposal: ProposedRecipe) {
  const { projectId, id, baseVersion, recipe } = proposal;
  return sha256(JSON.stringify([worker, grant, projectId, id, baseVersion, recipe]));
}

/** Compare independently instead of displaying decision results supplied by the network. */
export function reviewedProposal(
  item: ProposedRecipe,
  expected: { id: string; projectId: string; version: number },
  current: Recipe,
): Proposal {
  if (
    item?.id !== expected.id ||
    item.projectId !== expected.projectId ||
    item.baseVersion !== expected.version
  )
    throw new ProtocolError('Invalid proposal response.');
  const recipe = validateRecipe(item.recipe);
  return {
    id: item.id,
    projectId: item.projectId,
    baseVersion: item.baseVersion,
    recipe,
    approved: false,
    comparisons: compare(current, recipe),
  };
}

/** Coordinator-side operations. The bridge authenticates membership and source sharing first. */
export class ApprovalService {
  constructor(private portal: Portal) {}

  private grants(project: string): Record<string, string> {
    const value = this.portal.state.get<Record<string, string>>(key(project));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  }

  private sourceDevice(project: string, worker: string) {
    if (!uuid(worker)) return false;
    const device = this.portal.queue.workers(project).find((w) => w.id === worker && !w.revoked);
    return !!device?.invitationId && this.portal.state.get('source.' + device.invitationId) === true;
  }

  grant(project: string, worker: string) {
    const grant = this.grants(project)[worker];
    return uuid(grant) && this.sourceDevice(project, worker) ? grant : undefined;
  }

  configure(project: string, worker: string, enabled: boolean) {
    const { state, policy } = this.portal;
    atomic(state.db, () => {
      const p = policy.get(project);
      if (p.id !== project || !p.authority || typeof enabled !== 'boolean')
        throw new Error('Change remote approvals on the project coordinator.');
      if (!this.sourceDevice(project, worker))
        throw new Error('Choose a paired device with source access to this project.');
      // A promotion after demotion starts a fresh grant. Sibling roles and reviews stay intact.
      const grants = this.grants(project);
      if (!enabled) delete grants[worker];
      else if (!uuid(grants[worker])) grants[worker] = randomUUID();
      state.set(key(project), Object.keys(grants).length ? grants : undefined);
    });
  }

  drop(worker: string) {
    const { state, policy } = this.portal;
    atomic(state.db, () => {
      for (const project of policy.list()) {
        if (!project.authority) continue;
        const grants = this.grants(project.id);
        if (!Object.hasOwn(grants, worker)) continue;
        delete grants[worker];
        state.set(key(project.id), Object.keys(grants).length ? grants : undefined);
      }
    });
  }

  index(project: Project, worker: string): ReviewIndex | undefined {
    const grant = this.grant(project.id, worker);
    if (!grant) return;
    // An immutable proposal gets its own fetch. A collection of large recipes must
    // never push the catalog over the protocol response limit.
    const ids = this.portal.state.db
      .prepare(
        "SELECT id FROM policy_proposals WHERE project_id=? AND json_extract(proposal,'$.approved')=0 AND json_extract(proposal,'$.baseVersion')=? ORDER BY rowid DESC",
      )
      .all(project.id, project.version)
      .map((row) => String(row.id));
    return { grant, ids };
  }

  read(project: Project, worker: string, args: Record<string, unknown>): ProposedRecipe {
    if (!uuid(args.grant) || this.grant(project.id, worker) !== args.grant)
      throw new ProtocolError('Remote approval access changed. Refresh projects.', 403);
    const row =
      uuid(args.proposalId) &&
      this.portal.state.db
        .prepare('SELECT proposal FROM policy_proposals WHERE project_id=? AND id=?')
        .get(project.id, args.proposalId);
    const proposal: Proposal | undefined = row ? JSON.parse(String(row.proposal)) : undefined;
    if (
      !proposal ||
      proposal.projectId !== project.id ||
      proposal.id !== args.proposalId ||
      proposal.approved ||
      proposal.baseVersion !== project.version ||
      project.version !== args.version
    )
      throw new ProtocolError('This proposal is no longer current. Refresh projects.', 409);
    return { id: proposal.id, projectId: project.id, baseVersion: project.version, recipe: proposal.recipe };
  }

  /** Called in the same writer transaction as the pairing and grant checks. */
  approve(project: Project, worker: string, args: Record<string, unknown>) {
    const proposal = this.read(project, worker, args);
    if (
      !project.checkout ||
      Object.keys(args).some((field) => !['version', 'proposalId', 'grant', 'digest'].includes(field)) ||
      args.digest !== reviewDigest(worker, String(args.grant), proposal)
    )
      throw new ProtocolError('Review this proposal again before approval.', 409);
    const commands = checkoutCommands(project.checkout, proposal.recipe);
    if (
      proposal.recipe.suites
        .flatMap(suiteScripts)
        .some(
          (s) => !Object.hasOwn(commands, s.script) || scriptDigest(commands[s.script]) !== s.scriptDigest,
        )
    )
      throw new ProtocolError(
        'A proposed command changed or is unavailable. Check the coordinator checkout.',
        409,
      );
    try {
      // An Admin authorizes just this stored recipe on the coordinator. Recheck
      // source pins at trust time, rolling back the promotion if either step fails.
      const updated = this.portal.policy.approve(project.id, proposal.id);
      this.portal.policy.trust(project.id, updated.version);
      return { projectId: project.id, proposalId: proposal.id, version: updated.version };
    } catch {
      throw new ProtocolError(
        'Approval failed. Check the examples and allowlisted files on the coordinator.',
        409,
      );
    }
  }
}
