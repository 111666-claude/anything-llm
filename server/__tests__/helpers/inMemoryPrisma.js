/**
 * Minimal in-memory stand-in for the prisma client used by model/chat tests.
 * Supports the small query surface the models under test actually use:
 * create/findFirst/findMany/findUnique/update/delete/deleteMany/aggregate,
 * simple equality `where` clauses, single-field `orderBy`, `take`, `select`,
 * and the `user` include used by prompt-related models. `$transaction`
 * executes the callback against the same client (no isolation).
 */

function matchesWhere(row, where = {}) {
  return Object.entries(where).every(([key, condition]) => {
    if (
      condition !== null &&
      typeof condition === "object" &&
      !Array.isArray(condition)
    ) {
      if ("in" in condition) return condition.in.includes(row[key]);
      if ("not" in condition) return row[key] !== condition.not;
      return false;
    }
    return row[key] === condition;
  });
}

function applyOrderBy(rows, orderBy) {
  if (!orderBy) return rows;
  const clauses = Array.isArray(orderBy) ? orderBy : [orderBy];
  return [...rows].sort((a, b) => {
    for (const clause of clauses) {
      const [field, dir] = Object.entries(clause)[0];
      const av = a[field];
      const bv = b[field];
      if (av === bv || (av == null && bv == null)) continue;
      if (av == null) return 1;
      if (bv == null) return -1;
      const cmp = av < bv ? -1 : 1;
      return dir === "desc" ? -cmp : cmp;
    }
    return 0;
  });
}

function applySelect(row, select) {
  if (!select) return row;
  const out = {};
  for (const [key, enabled] of Object.entries(select))
    if (enabled) out[key] = row[key];
  return out;
}

function makeTable(name, db) {
  const state = db._state;
  if (!state.sequences[name]) state.sequences[name] = 1;

  const rows = () => state.tables[name];

  function resolveIncludes(row, include) {
    if (!include) return row;
    const out = { ...row };
    for (const [relation, arg] of Object.entries(include)) {
      if (relation === "user") {
        // Prompt-related models relate to users via createdBy/modifiedBy/user_id.
        const fk = ["createdBy", "modifiedBy", "user_id", "userId"].find(
          (field) => row[field] !== undefined && row[field] !== null
        );
        const user = fk
          ? (state.tables.users || []).find((u) => u.id === row[fk]) || null
          : null;
        out.user =
          user && arg?.select ? applySelect(user, arg.select) : user || null;
      } else {
        // Unmodelled relations (eg: workspaces.documents) resolve empty.
        out[relation] = arg === true ? [] : [];
      }
    }
    return out;
  }

  return {
    create: async ({ data = {}, include } = {}) => {
      const row = { id: state.sequences[name]++, ...data };
      if (row.createdAt === undefined) row.createdAt = new Date();
      rows().push(row);
      return resolveIncludes(row, include);
    },
    findFirst: async ({ where, orderBy, select, include } = {}) => {
      const row = applyOrderBy(
        rows().filter((r) => matchesWhere(r, where)),
        orderBy
      )[0];
      if (!row) return null;
      return applySelect(resolveIncludes(row, include), select);
    },
    findMany: async ({ where, orderBy, take, select, include } = {}) => {
      let result = applyOrderBy(
        rows().filter((r) => matchesWhere(r, where)),
        orderBy
      );
      if (typeof take === "number") result = result.slice(0, take);
      return result.map((row) =>
        applySelect(resolveIncludes(row, include), select)
      );
    },
    findUnique: async ({ where, select, include } = {}) => {
      const row = rows().find((r) => matchesWhere(r, where));
      if (!row) return null;
      return applySelect(resolveIncludes(row, include), select);
    },
    update: async ({ where, data = {}, include } = {}) => {
      const row = rows().find((r) => matchesWhere(r, where));
      if (!row) throw new Error(`Record to update not found in ${name}.`);
      Object.assign(row, data);
      return resolveIncludes(row, include);
    },
    updateMany: async ({ where, data = {} } = {}) => {
      const targets = rows().filter((r) => matchesWhere(r, where));
      targets.forEach((row) => Object.assign(row, data));
      return { count: targets.length };
    },
    delete: async ({ where } = {}) => {
      const index = rows().findIndex((r) => matchesWhere(r, where));
      if (index === -1) throw new Error(`Record to delete not found in ${name}.`);
      return rows().splice(index, 1)[0];
    },
    deleteMany: async ({ where } = {}) => {
      const before = rows().length;
      state.tables[name] = rows().filter((r) => !matchesWhere(r, where));
      return { count: before - state.tables[name].length };
    },
    aggregate: async ({ where, _max, _sum, _count } = {}) => {
      const targets = rows().filter((r) => matchesWhere(r, where));
      const out = {};
      if (_max) {
        out._max = {};
        for (const field of Object.keys(_max)) {
          const values = targets
            .map((r) => r[field])
            .filter((v) => v !== null && v !== undefined);
          out._max[field] = values.length ? Math.max(...values) : null;
        }
      }
      if (_sum) {
        out._sum = {};
        for (const field of Object.keys(_sum))
          out._sum[field] = targets.reduce(
            (acc, r) => acc + (Number(r[field]) || 0),
            0
          );
      }
      if (_count) out._count = targets.length;
      return out;
    },
    count: async ({ where } = {}) =>
      rows().filter((r) => matchesWhere(r, where)).length,
  };
}

function buildClient() {
  let client;
  const db = {
    _state: { tables: {}, sequences: {} },
    _reset() {
      this._state.tables = {};
      this._state.sequences = {};
    },
  };
  client = new Proxy(db, {
    get(target, prop) {
      if (prop in target) return target[prop];
      if (prop === "$transaction")
        return async (fn) => (typeof fn === "function" ? fn(client) : null);
      if (prop === "$connect" || prop === "$disconnect") return async () => {};
      if (!(prop in target._state.tables)) target._state.tables[prop] = [];
      return makeTable(prop, client);
    },
  });
  return client;
}

let current = null;

/**
 * Lazily-created singleton client shared by the jest.mock factory and the
 * test file. Call `db()._reset()` in beforeEach to isolate tests.
 */
function db() {
  if (!current) current = buildClient();
  return current;
}

module.exports = { db };
