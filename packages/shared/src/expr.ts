// The computed-column expression language (PRD AC-DATA-10-2, decision D42): numbers, column
// names, `+ - * /`, unary minus, parentheses, and the functions `round`, `abs`, `min`, `max`, and
// `log`. Expressions are tokenized and parsed by hand into a small tree and evaluated by walking
// it; nothing is ever passed to `eval` or `Function`. Columns and functions are found in `Map`s,
// never as properties of plain objects, so names such as `constructor` or `__proto__` reach
// nothing but the "unknown column" error.

/** Longest expression, in characters (PROPOSAL, D42). */
export const EXPRESSION_MAX_LENGTH = 500;

/** Deepest nesting of parentheses, calls, and unary minus (PROPOSAL, D42). */
export const EXPRESSION_MAX_DEPTH = 32;

/** Longest column name inside `[ ]`. */
const BRACKET_NAME_MAX_LENGTH = 100;

export type ExpressionNode =
  | { kind: "number"; value: number }
  | { kind: "column"; name: string; position: number }
  | { kind: "negate"; arg: ExpressionNode }
  | { kind: "binary"; op: "+" | "-" | "*" | "/"; left: ExpressionNode; right: ExpressionNode }
  | { kind: "call"; fn: FunctionName; args: ExpressionNode[] };

/** Why an expression was refused, and where (a 0-based character index), for an inline error. */
export interface ExpressionError {
  message: string;
  position?: number;
}

export type ParseResult =
  { ok: true; node: ExpressionNode } | { ok: false; error: ExpressionError };

type FunctionName = "round" | "abs" | "min" | "max" | "log";

/** The allowlisted functions with their argument counts (`max` undefined: any number). */
const FUNCTIONS: ReadonlyMap<string, { name: FunctionName; min: number; max?: number }> = new Map([
  ["round", { name: "round", min: 1, max: 2 }],
  ["abs", { name: "abs", min: 1, max: 1 }],
  ["min", { name: "min", min: 1 }],
  ["max", { name: "max", min: 1 }],
  ["log", { name: "log", min: 1, max: 1 }],
]);

type Token =
  | { kind: "number"; value: number; position: number }
  | { kind: "name"; text: string; position: number; bracketed: boolean }
  | { kind: "symbol"; text: "+" | "-" | "*" | "/" | "(" | ")" | ","; position: number }
  | { kind: "end"; position: number };

const NUMBER_PATTERN = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/;
const NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*/;
const SYMBOLS = new Set(["+", "-", "*", "/", "(", ")", ","]);

class Refusal extends Error {
  constructor(
    message: string,
    readonly position?: number,
  ) {
    super(message);
  }
}

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let at = 0;
  while (at < text.length) {
    const char = text.charAt(at);
    if (/\s/.test(char)) {
      at += 1;
      continue;
    }
    const rest = text.slice(at);
    const number = NUMBER_PATTERN.exec(rest);
    if (number !== null) {
      const value = Number(number[0]);
      if (!Number.isFinite(value)) throw new Refusal(`The number ${number[0]} is too large.`, at);
      tokens.push({ kind: "number", value, position: at });
      at += number[0].length;
      continue;
    }
    const name = NAME_PATTERN.exec(rest);
    if (name !== null) {
      tokens.push({ kind: "name", text: name[0], position: at, bracketed: false });
      at += name[0].length;
      continue;
    }
    if (char === "[") {
      const close = text.indexOf("]", at + 1);
      if (close < 0) throw new Refusal("Close the column name with ].", at);
      const inner = text.slice(at + 1, close).trim();
      if (inner === "" || inner.length > BRACKET_NAME_MAX_LENGTH) {
        throw new Refusal("Write a column name between [ and ].", at);
      }
      tokens.push({ kind: "name", text: inner, position: at, bracketed: true });
      at = close + 1;
      continue;
    }
    if (SYMBOLS.has(char)) {
      tokens.push({ kind: "symbol", text: char as "+", position: at });
      at += 1;
      continue;
    }
    throw new Refusal(
      `“${char}” is not allowed. Use numbers, column names, + - * /, parentheses, and round, abs, min, max, or log.`,
      at,
    );
  }
  tokens.push({ kind: "end", position: text.length });
  return tokens;
}

/** A recursive-descent parser over the tokens; `depth` bounds the nesting. */
class Parser {
  private index = 0;

  constructor(private readonly tokens: readonly Token[]) {}

  private peek(): Token {
    return this.tokens[this.index] ?? { kind: "end", position: 0 };
  }

  private next(): Token {
    const token = this.peek();
    this.index += 1;
    return token;
  }

  private isSymbol(text: string): boolean {
    const token = this.peek();
    return token.kind === "symbol" && token.text === text;
  }

  private expect(text: string) {
    const token = this.next();
    if (token.kind !== "symbol" || token.text !== text) {
      throw new Refusal(`Expected “${text}” here.`, token.position);
    }
  }

  parse(): ExpressionNode {
    const node = this.sum(0);
    const rest = this.peek();
    if (rest.kind !== "end") {
      throw new Refusal("Expected an operator such as + or * here.", rest.position);
    }
    return node;
  }

  private sum(depth: number): ExpressionNode {
    let node = this.product(depth);
    while (this.isSymbol("+") || this.isSymbol("-")) {
      const op = (this.next() as { text: "+" | "-" }).text;
      node = { kind: "binary", op, left: node, right: this.product(depth) };
    }
    return node;
  }

  private product(depth: number): ExpressionNode {
    let node = this.unary(depth);
    while (this.isSymbol("*") || this.isSymbol("/")) {
      const op = (this.next() as { text: "*" | "/" }).text;
      node = { kind: "binary", op, left: node, right: this.unary(depth) };
    }
    return node;
  }

  private unary(depth: number): ExpressionNode {
    if (depth > EXPRESSION_MAX_DEPTH) {
      throw new Refusal("The expression is nested too deeply.", this.peek().position);
    }
    if (this.isSymbol("-")) {
      this.next();
      return { kind: "negate", arg: this.unary(depth + 1) };
    }
    if (this.isSymbol("+")) {
      this.next();
      return this.unary(depth + 1);
    }
    return this.primary(depth);
  }

  private primary(depth: number): ExpressionNode {
    const token = this.next();
    if (token.kind === "number") return { kind: "number", value: token.value };
    if (token.kind === "symbol" && token.text === "(") {
      const node = this.sum(depth + 1);
      this.expect(")");
      return node;
    }
    if (token.kind === "name") {
      if (!token.bracketed && this.isSymbol("(")) return this.call(token, depth);
      return { kind: "column", name: token.text, position: token.position };
    }
    if (token.kind === "end") throw new Refusal("The expression is incomplete.", token.position);
    throw new Refusal(`Expected a number or a column name here.`, token.position);
  }

  private call(token: Token & { kind: "name" }, depth: number): ExpressionNode {
    const fn = FUNCTIONS.get(token.text);
    if (fn === undefined) {
      throw new Refusal(
        `${token.text}() is not an allowed function. Use round, abs, min, max, or log.`,
        token.position,
      );
    }
    this.expect("(");
    const args: ExpressionNode[] = [];
    if (!this.isSymbol(")")) {
      args.push(this.sum(depth + 1));
      while (this.isSymbol(",")) {
        this.next();
        args.push(this.sum(depth + 1));
      }
    }
    this.expect(")");
    if (args.length < fn.min || (fn.max !== undefined && args.length > fn.max)) {
      const values = (n: number) => `${n} ${n === 1 ? "value" : "values"}`;
      const count =
        fn.max === undefined
          ? `at least ${values(fn.min)}`
          : fn.min === fn.max
            ? values(fn.min)
            : `${fn.min} or ${values(fn.max)}`;
      throw new Refusal(`${fn.name}() takes ${count}.`, token.position);
    }
    return { kind: "call", fn: fn.name, args };
  }
}

/** Parses an expression into its tree, or says why and where it is refused. */
export function parseExpression(text: string): ParseResult {
  if (text.trim() === "") return { ok: false, error: { message: "Enter an expression." } };
  if (text.length > EXPRESSION_MAX_LENGTH) {
    return {
      ok: false,
      error: { message: `Use at most ${EXPRESSION_MAX_LENGTH} characters.` },
    };
  }
  try {
    return { ok: true, node: new Parser(tokenize(text)).parse() };
  } catch (err) {
    if (err instanceof Refusal) {
      return {
        ok: false,
        error:
          err.position === undefined
            ? { message: err.message }
            : { message: err.message, position: err.position },
      };
    }
    throw err;
  }
}

/** A column an expression may read: by its name, with its type. */
export interface ExpressionColumn {
  id: string;
  name: string;
  type: string;
}

/** A checked expression: the column IDs it reads and a function computing it for one row. */
export interface CompiledExpression {
  columnIds: string[];
  evaluate: (data: ReadonlyMap<string, unknown> | Record<string, unknown>) => number | null;
}

export type CompileResult =
  { ok: true; expression: CompiledExpression } | { ok: false; error: ExpressionError };

const finite = (value: number): number | null => (Number.isFinite(value) ? value : null);

/**
 * Parses `text` and checks every name against `columns`: a name must be a column, and a number
 * column. Evaluating gives a number, or null (an empty cell) when an operand is empty or not a
 * number, on division by zero, for `log` of zero or less, and for results too large to store.
 * `min` and `max` skip empty values and are empty only when all are.
 */
export function compileExpression(
  text: string,
  columns: readonly ExpressionColumn[],
): CompileResult {
  const parsed = parseExpression(text);
  if (!parsed.ok) return parsed;
  const byName = new Map(columns.map((column) => [column.name, column]));
  const used = new Map<string, string>();
  const check = (node: ExpressionNode): ExpressionError | null => {
    switch (node.kind) {
      case "number":
        return null;
      case "column": {
        const column = byName.get(node.name);
        if (column === undefined) {
          return { message: `There is no column named “${node.name}”.`, position: node.position };
        }
        if (column.type !== "number") {
          return {
            message: `“${node.name}” is not a number column. Cast it to a number first.`,
            position: node.position,
          };
        }
        used.set(node.name, column.id);
        return null;
      }
      case "negate":
        return check(node.arg);
      case "binary":
        return check(node.left) ?? check(node.right);
      case "call":
        for (const arg of node.args) {
          const error = check(arg);
          if (error !== null) return error;
        }
        return null;
    }
  };
  const error = check(parsed.node);
  if (error !== null) return { ok: false, error };

  const ids = new Map(used);
  const evaluate = (data: ReadonlyMap<string, unknown> | Record<string, unknown>) => {
    const read = (id: string): unknown =>
      data instanceof Map
        ? data.get(id)
        : Object.hasOwn(data, id)
          ? (data as Record<string, unknown>)[id]
          : undefined;
    const run = (node: ExpressionNode): number | null => {
      switch (node.kind) {
        case "number":
          return node.value;
        case "column": {
          const value = read(ids.get(node.name) ?? "");
          return typeof value === "number" && Number.isFinite(value) ? value : null;
        }
        case "negate": {
          const value = run(node.arg);
          return value === null ? null : -value;
        }
        case "binary": {
          const left = run(node.left);
          const right = run(node.right);
          if (left === null || right === null) return null;
          switch (node.op) {
            case "+":
              return finite(left + right);
            case "-":
              return finite(left - right);
            case "*":
              return finite(left * right);
            case "/":
              return right === 0 ? null : finite(left / right);
          }
          return null;
        }
        case "call":
          return call(node.fn, node.args.map(run));
      }
    };
    const result = run(parsed.node);
    // -0 is stored and shown as 0.
    return result === null ? null : result === 0 ? 0 : result;
  };
  return { ok: true, expression: { columnIds: [...new Set(ids.values())], evaluate } };
}

function call(fn: FunctionName, args: (number | null)[]): number | null {
  switch (fn) {
    case "abs":
      return args[0] === null || args[0] === undefined ? null : Math.abs(args[0]);
    case "log": {
      const value = args[0];
      return value === null || value === undefined || value <= 0 ? null : finite(Math.log(value));
    }
    case "round": {
      const value = args[0];
      const digits = args.length > 1 ? args[1] : 0;
      if (value === null || value === undefined || digits === null || digits === undefined) {
        return null;
      }
      // 0 to 10 decimal places; halves round away from zero.
      if (!Number.isInteger(digits) || digits < 0 || digits > 10) return null;
      const factor = 10 ** digits;
      const scaled = Math.round(Math.abs(value) * factor + Number.EPSILON * factor) / factor;
      return finite(Math.sign(value) * scaled);
    }
    case "min":
    case "max": {
      const present = args.filter((value): value is number => value !== null);
      if (present.length === 0) return null;
      return fn === "min" ? Math.min(...present) : Math.max(...present);
    }
  }
}
