import { randomUUID } from 'node:crypto';
import { lstatSync, readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import {
  canonicalDestination,
  canonicalDir,
  hasGitAncestor,
  keyOf,
  overlaps,
  within,
} from '../storage/files.js';
import { validateManifest } from '../storage/manifest.js';
import { sourceCandidates, reviewSources } from '../storage/capture.js';
import { suiteScripts } from './execution.js';
import { inspectCheckout, inspectManifest, scriptPins, type Inventory } from './inventory.js';
import {
  assert,
  defaultRecipe,
  objectKeys,
  projectName,
  sorted,
  validateCatalog,
  validateRecipe,
} from './recipe.js';
import { compare, findings } from './rules.js';
import type {
  Bindings,
  CatalogItem,
  Finding,
  Project,
  Proposal,
  ReadBlob,
  Recipe,
  SnapshotManifest,
} from './types.js';

function key(name: string): string {
  return name.normalize('NFKC').trim().toLowerCase();
}

function existingCheckout(value: string): string {
  const dir = canonicalDir(value);
  assert(dirname(dir) !== dir, 'Cannot enroll an entire filesystem');
  return dir;
}

function unpack(row: Record<string, unknown>): Project {
  const { id, name, version, framework, scripts } = JSON.parse(String(row.catalog)) as CatalogItem;
  return {
    id,
    name,
    version,
    framework,
    scripts,
    ...(row.checkout ? { checkout: String(row.checkout) } : {}),
    ...(row.store ? { store: String(row.store) } : {}),
    trusted: row.trusted_version === version,
    authority: !!row.authority,
  };
}

const projects = 'SELECT p.*, c.catalog FROM policy_projects p JOIN policy_catalog c USING (id, version)';

/** Device-local paths and approvals never enter the versioned, exportable catalog. */
export class Registry {
  constructor(
    protected readonly db: DatabaseSync,
    protected readonly clock: () => number = Date.now,
    protected readonly readBlob?: ReadBlob,
  ) {
    db.exec(
      'CREATE TABLE IF NOT EXISTS policy_projects (' +
        'id TEXT PRIMARY KEY, name_key TEXT NOT NULL UNIQUE, version INTEGER NOT NULL, authority INTEGER NOT NULL, ' +
        'trusted_version INTEGER, checkout TEXT, store TEXT, inventory TEXT);' +
        'CREATE TABLE IF NOT EXISTS policy_detached (' +
        'id TEXT PRIMARY KEY, version INTEGER NOT NULL, authority INTEGER NOT NULL);' +
        'CREATE TABLE IF NOT EXISTS policy_catalog (' +
        'id TEXT NOT NULL, version INTEGER NOT NULL, catalog TEXT NOT NULL, PRIMARY KEY(id, version));' +
        'CREATE TABLE IF NOT EXISTS policy_proposals (' +
        'project_id TEXT NOT NULL, id TEXT PRIMARY KEY, proposal TEXT NOT NULL);' +
        'CREATE TABLE IF NOT EXISTS policy_sources (' +
        'project_id TEXT NOT NULL, id TEXT NOT NULL, manifest TEXT NOT NULL, inventory TEXT NOT NULL, ' +
        'PRIMARY KEY(project_id, id));',
    );
  }

  /** A caller can include planning and queue submission in one outer SQLite transaction. */
  protected atomic<T>(operation: () => T): T {
    const nested = this.db.isTransaction;
    this.db.exec(nested ? 'SAVEPOINT policy_change' : 'BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.db.exec(nested ? 'RELEASE policy_change' : 'COMMIT');
      return result;
    } catch (err) {
      if (this.db.isTransaction) {
        this.db.exec(nested ? 'ROLLBACK TO policy_change; RELEASE policy_change' : 'ROLLBACK');
      }
      throw err;
    }
  }

  list(): Project[] {
    return this.db
      .prepare(projects + ' ORDER BY p.name_key')
      .all()
      .map(unpack);
  }

  /** Forget the active binding and approval. Keep the revision boundary for future pairings. */
  detach(projectId: string): void {
    this.atomic(() => {
      const p = this.get(projectId);
      assert(p.id === projectId, 'Expected a project ID');
      this.db.prepare('INSERT INTO policy_detached VALUES (?,?,?)').run(p.id, p.version, Number(p.authority));
      this.db.prepare('DELETE FROM policy_projects WHERE id=?').run(p.id);
    });
  }

  get(idOrName: string): Project {
    const row = this.db.prepare(projects + ' WHERE p.id=? OR p.name_key=?').get(idOrName, key(idOrName));
    assert(row, 'Unknown project');
    return unpack(row);
  }

  resolve(cwd: string): Project | undefined {
    if (!cwd?.trim()) return;
    let dir: string;
    try {
      dir = canonicalDir(cwd);
    } catch {
      return;
    }
    // Resolve against local bindings before reading even one project catalog or review.
    const candidates = this.db
      .prepare('SELECT id,checkout FROM policy_projects WHERE checkout IS NOT NULL')
      .all()
      .filter((p) => within(String(p.checkout), dir));
    if (candidates.length !== 1) return;
    const candidate = candidates[0];
    // A nested, unrelated checkout does not inherit the enclosing project's agent context.
    try {
      while (keyOf(dir) !== keyOf(String(candidate.checkout))) {
        if (lstatSync(join(dir, '.git'), { throwIfNoEntry: false }) || dirname(dir) === dir) return;
        dir = dirname(dir);
      }
      if (canonicalDir(dir) !== canonicalDir(String(candidate.checkout))) return;
    } catch {
      return;
    }
    return this.get(String(candidate.id));
  }

  private checkBindings(id: string, bindings: Bindings): void {
    const { checkout, store } = bindings;
    if (store && checkout) assert(!overlaps(store, checkout), 'Store overlaps checkout');
    for (const p of this.list()) {
      if (p.id === id) continue;
      for (const path of [p.store, p.checkout]) {
        if (path)
          assert(
            !((checkout && overlaps(checkout, path)) || (store && overlaps(store, path))),
            'Folder is already bound to a project',
          );
      }
    }
  }

  private save(item: CatalogItem): void {
    this.db
      .prepare('INSERT INTO policy_catalog(id, version, catalog) VALUES (?,?,?)')
      .run(item.id, item.version, JSON.stringify(item));
  }

  add(folder: string, name?: string): Project {
    const checkout = existingCheckout(folder);
    const id = randomUUID();
    // Refuse known overlaps before indexing files. Repeat the check inside the
    // transaction in case a second process enrolled this checkout meanwhile.
    this.checkBindings(id, { checkout });
    const inventory = inspectCheckout(checkout);
    const item = validateCatalog({
      id,
      name: projectName(name ?? basename(checkout)),
      version: 1,
      framework: inventory.framework,
      scripts: sorted(Object.keys(inventory.scripts)),
      recipe: defaultRecipe(),
    });
    return this.atomic(() => {
      this.checkBindings(item.id, { checkout });
      this.save(item);
      this.db
        .prepare(
          'INSERT INTO policy_projects(id, name_key, version, authority, trusted_version, checkout, inventory) ' +
            'VALUES (?,?,1,1,1,?,?)',
        )
        .run(item.id, key(item.name), checkout, JSON.stringify(inventory));
      return this.get(item.id);
    });
  }

  link(
    project: string,
    bindings: Bindings = {},
    verifiedDestination?: (projectId: string, path: string) => string | undefined,
  ): Project {
    objectKeys(bindings, ['checkout', 'store']);
    return this.atomic(() => {
      const p = this.get(project);
      const checkout = bindings.checkout === undefined ? p.checkout : existingCheckout(bindings.checkout);
      const store = bindings.store === undefined ? p.store : canonicalDestination(bindings.store);
      // A combined rebind cannot turn the previous managed copy into a source
      // tree or offer an old checkout for replacement during the same operation.
      if (checkout && p.store)
        assert(!overlaps(checkout, p.store), 'Checkout overlaps previous snapshot folder');
      if (store && p.checkout)
        assert(!overlaps(store, p.checkout), 'Snapshot folder overlaps previous checkout');
      if (store && store !== p.store) {
        assert(!hasGitAncestor(store), 'Store must be outside a Git checkout');
        // A missing or emptied directory can still have a previous owner and snapshot.
        const restored = verifiedDestination?.(p.id, store) === store;
        const stat = lstatSync(store, { throwIfNoEntry: false });
        assert(
          !stat || (stat.isDirectory() && (restored || !readdirSync(store).length)),
          'Store must be new, empty or a verified copy of this project',
        );
      }
      this.checkBindings(p.id, { checkout, store });
      const recipe = this.policy(p.id);
      const revoke =
        p.checkout !== checkout && (recipe.suites.some((s) => s.script) || !!recipe.sourceAllowlist?.length);
      this.db
        .prepare(
          'UPDATE policy_projects SET checkout=?, store=?, ' +
            'trusted_version=CASE WHEN ? THEN NULL ELSE trusted_version END WHERE id=?',
        )
        .run(checkout ?? null, store ?? null, Number(revoke), p.id);
      return this.get(p.id);
    });
  }

  export(project: string, version?: number): CatalogItem {
    const p = this.get(project);
    const row = this.db
      .prepare('SELECT catalog FROM policy_catalog WHERE id=? AND version=?')
      .get(p.id, version ?? p.version);
    assert(row, 'Unknown policy version');
    return JSON.parse(String(row.catalog)) as CatalogItem;
  }

  import(value: CatalogItem): Project {
    const item = validateCatalog(value);
    return this.atomic(() => {
      const existing = this.db.prepare(projects + ' WHERE p.id=?').get(item.id);
      const previous =
        existing ??
        this.db
          .prepare(
            'SELECT d.*, c.catalog FROM policy_detached d JOIN policy_catalog c USING (id, version) WHERE d.id=?',
          )
          .get(item.id);
      if (previous) {
        const p = unpack(previous);
        assert(!p.authority, 'Cannot replace a coordinator project');
        assert(item.version >= p.version, 'Stale catalog revision');
        if (item.version === p.version) {
          assert(
            isDeepStrictEqual(item, JSON.parse(String(previous.catalog))),
            'Conflicting catalog revision',
          );
          if (existing) return p;
        }
      }
      // Independently replay the coordinator's policy examples before replacing
      // a companion's current revision, local bindings or device approval.
      assert(
        compare(item.recipe, item.recipe).every((c) => c.matches),
        'Policy examples failed',
      );
      const conflict = this.db
        .prepare('SELECT id FROM policy_projects WHERE name_key=? AND id<>?')
        .get(key(item.name), item.id);
      if (conflict) throw new ProjectNameConflict(item.name);
      if (item.version !== previous?.version) this.save(item);
      this.db.prepare('DELETE FROM policy_detached WHERE id=?').run(item.id);
      this.db
        .prepare(
          'INSERT INTO policy_projects(id, name_key, version, authority) VALUES (?,?,?,0) ' +
            'ON CONFLICT(id) DO UPDATE SET version=excluded.version, name_key=excluded.name_key, trusted_version=NULL',
        )
        .run(item.id, key(item.name), item.version);
      return this.get(item.id);
    });
  }

  trust(project: string, version: number): Project {
    return this.atomic(() => {
      const p = this.get(project);
      assert(p.version === version, 'Review the current version before trusting');
      if (p.authority) this.verifySources(p, this.policy(p.id));
      this.db.prepare('UPDATE policy_projects SET trusted_version=version WHERE id=?').run(p.id);
      return this.get(p.id);
    });
  }

  /** Disconnecting a companion revokes permission without discarding offline source or local bindings. */
  distrust(project: string): Project {
    return this.atomic(() => {
      const p = this.get(project);
      this.db.prepare('UPDATE policy_projects SET trusted_version=NULL WHERE id=?').run(p.id);
      return this.get(p.id);
    });
  }

  policy(project: string, version?: number): Recipe {
    return this.export(project, version).recipe;
  }

  /** Script digests come from the explicit local binding, never from another device. */
  inventory(project: string): Record<string, string> {
    const p = this.get(project);
    assert(p.checkout, 'Project has no checkout');
    return inspectCheckout(p.checkout).scripts;
  }

  protected local(p: Project): Project {
    assert(p.authority, 'This operation needs the project coordinator');
    return p;
  }

  private reviewRoot(project: string, version: number) {
    const p = this.local(this.get(project));
    assert(p.version === version && p.checkout, 'Review the current coordinator checkout.');
    return p.checkout;
  }

  sourceCandidates(project: string, version: number) {
    return sourceCandidates(this.reviewRoot(project, version));
  }

  reviewSource(project: string, version: number, path: string, digest: string) {
    return reviewSources(this.reviewRoot(project, version), [{ path, digest }]);
  }

  private verifySources(p: Project, recipe: Recipe) {
    const expanded = recipe.suites.filter((s) => s.preparation || s.timeouts || s.isolation);
    if (!expanded.length && !recipe.sourceAllowlist?.length) return;
    assert(p.checkout, 'Review the coordinator checkout.');
    if (recipe.sourceAllowlist?.length) reviewSources(p.checkout, recipe.sourceAllowlist);
    if (expanded.length) {
      const current = scriptPins(p.checkout);
      for (const { script, scriptDigest } of expanded.flatMap(suiteScripts))
        assert(
          Object.hasOwn(current, script) && current[script] === scriptDigest,
          'Review the current coordinator command for ' + script + '.',
        );
    }
  }

  trustedSources(projectId: string) {
    const p = this.get(projectId);
    assert(p.id === projectId, 'Source permission requires the project ID');
    return p.trusted ? (this.policy(p.id, p.version).sourceAllowlist ?? []) : [];
  }

  protected source(p: Project, manifest: SnapshotManifest): Inventory {
    assert(manifest.projectId === p.id, 'Snapshot belongs to another project');
    const cached = this.db
      .prepare('SELECT inventory FROM policy_sources WHERE project_id=? AND id=?')
      .get(p.id, manifest.id);
    if (cached) return JSON.parse(String(cached.inventory)) as Inventory;
    const inventory = inspectManifest(p, manifest, this.readBlob);
    this.db
      .prepare('INSERT OR IGNORE INTO policy_sources(project_id,id,manifest,inventory) VALUES (?,?,?,?)')
      .run(p.id, manifest.id, JSON.stringify(manifest), JSON.stringify(inventory));
    return inventory;
  }

  protected manifest(projectId: string, id: string): SnapshotManifest {
    const row = this.db
      .prepare('SELECT manifest FROM policy_sources WHERE project_id=? AND id=?')
      .get(projectId, id);
    assert(row, 'Missing policy baseline');
    return JSON.parse(String(row.manifest)) as SnapshotManifest;
  }

  check(project: string, manifest?: SnapshotManifest): Finding[] {
    const p = this.get(project);
    const inventory = manifest
      ? this.source(p, validateManifest(manifest, this.trustedSources(p.id)))
      : p.checkout
        ? inspectCheckout(p.checkout, this.policy(p.id).sourceAllowlist)
        : undefined;
    assert(inventory, 'Rules check needs a snapshot or a local checkout');
    return findings(this.policy(p.id), inventory);
  }

  propose(project: string, value: Recipe, version?: number): Proposal {
    const recipe = validateRecipe(value);
    return this.atomic(() => {
      const p = this.local(this.get(project));
      assert(version === undefined || p.version === version, 'Review the current revision.');
      this.verifySources(p, recipe);
      const proposal: Proposal = {
        id: randomUUID(),
        projectId: p.id,
        recipe,
        baseVersion: p.version,
        approved: false,
        comparisons: compare(this.policy(p.id), recipe),
      };
      this.db
        .prepare('INSERT INTO policy_proposals(project_id,id,proposal) VALUES (?,?,?)')
        .run(p.id, proposal.id, JSON.stringify(proposal));
      return proposal;
    });
  }

  proposals(project: string): Proposal[] {
    return this.db
      .prepare('SELECT proposal FROM policy_proposals WHERE project_id=? ORDER BY rowid DESC')
      .all(this.get(project).id)
      .map((row) => JSON.parse(String(row.proposal)) as Proposal);
  }

  protected apply(p: Project, proposalId: string): Recipe {
    const row = this.db
      .prepare('SELECT proposal FROM policy_proposals WHERE project_id=? AND id=?')
      .get(p.id, proposalId);
    assert(row, 'Unknown proposal');
    const proposal = JSON.parse(String(row.proposal)) as Proposal;
    assert(proposal.baseVersion === p.version && !proposal.approved, 'Stale proposal');
    const recipe = validateRecipe(proposal.recipe);
    this.verifySources(p, recipe);
    assert(
      compare(this.policy(p.id), recipe).every((c) => c.matches),
      'Policy examples failed',
    );
    const inventory = p.checkout ? inspectCheckout(p.checkout) : undefined;
    const item = validateCatalog({
      id: p.id,
      name: p.name,
      version: p.version + 1,
      recipe,
      framework: inventory?.framework ?? p.framework,
      scripts: inventory ? sorted(Object.keys(inventory.scripts)) : p.scripts,
    });
    this.save(item);
    // Even with policy approval, a scripted revision still needs device-local trust.
    this.db
      .prepare('UPDATE policy_projects SET version=?,trusted_version=?,inventory=? WHERE id=?')
      .run(
        item.version,
        recipe.suites.some((s) => s.script) || recipe.sourceAllowlist?.length ? null : item.version,
        inventory ? JSON.stringify(inventory) : null,
        item.id,
      );
    proposal.approved = true;
    this.db
      .prepare('UPDATE policy_proposals SET proposal=? WHERE id=?')
      .run(JSON.stringify(proposal), proposal.id);
    return recipe;
  }
}

export class ProjectNameConflict extends Error {
  constructor(name: string) {
    super(
      `This device already tracks a different project named “${name}”. To replace it, select the old project, choose Settings → Remove project, then Devices → Refresh projects.`,
    );
  }
}
