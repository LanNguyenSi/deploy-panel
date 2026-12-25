/**
 * An in-memory `server` table for route tests: `findFirst`, `findMany` and
 * `findUnique` over rows in the given order, reading `where` the way Prisma
 * does (equality, null, AND, OR, string operators) and honouring `take`. It
 * holds no rule about who may see a row. Anything it does not implement throws,
 * so a query it would misread fails the test.
 */
export type StoredServer = { id: string; name: string; userId: string | null } & Record<string, unknown>;

type Where = Record<string, unknown>;

const STRING_OPERATORS: Record<string, (value: string, arg: string) => boolean> = {
  equals: (value, arg) => value === arg,
  contains: (value, arg) => value.includes(arg),
  startsWith: (value, arg) => value.startsWith(arg),
  endsWith: (value, arg) => value.endsWith(arg),
};

function matchesValue(value: unknown, condition: unknown): boolean {
  if (condition === null || typeof condition === "string") return value === condition;
  if (typeof condition !== "object" || Array.isArray(condition)) {
    throw new Error(`server store: unknown condition ${JSON.stringify(condition)}`);
  }
  return Object.entries(condition as Where).every(([operator, arg]) => {
    const test = STRING_OPERATORS[operator];
    if (!test || typeof arg !== "string") throw new Error(`server store: unknown operator ${operator}`);
    return typeof value === "string" && test(value, arg);
  });
}

function matches(row: StoredServer, where: Where): boolean {
  return Object.entries(where).every(([key, condition]) => {
    // Prisma drops an `undefined` condition.
    if (condition === undefined) return true;
    if (key === "AND") return [condition].flat().every((part) => matches(row, part as Where));
    if (key === "OR") return (condition as Where[]).some((part) => matches(row, part));
    if (!(key in row)) throw new Error(`server store: unknown key ${key}`);
    return matchesValue(row[key], condition);
  });
}

function assertArgs(args: object, known: string[]) {
  for (const key of Object.keys(args)) {
    if (!known.includes(key)) throw new Error(`server store: unknown argument ${key}`);
  }
}

export function serverStore(rows: StoredServer[]) {
  const select = (where: Where = {}) => rows.filter((row) => matches(row, where));
  return {
    findFirst: async (args: { where?: Where }) => {
      assertArgs(args, ["where"]);
      return select(args.where)[0] ?? null;
    },
    findMany: async (args: { where?: Where; take?: number }) => {
      assertArgs(args, ["where", "take"]);
      return select(args.where).slice(0, args.take);
    },
    findUnique: async (args: { where: Where }) => {
      assertArgs(args, ["where"]);
      return select(args.where)[0] ?? null;
    },
  };
}
