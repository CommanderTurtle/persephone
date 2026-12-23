/**
 * Countku engine v8.
 *
 * Generated from Orc's app/countku/index.fs and checked against the rendered
 * browser output. Do not hand-edit the engine block; run `bun sync:engine`.
 * Source engine SHA-256: 70775655efb10902b3af5d42c8d19005dc0b9823d141fba6935baec476d98d6b
 */

// COUNTKU ENGINE v8.0 — executable Tables 1–6
// One table-driven language feeds syllables, parsing, evaluation, and LaTeX.
// ============================================================================

// === TABLES 1–6: one lexicon, one grammar, one AST ===
// The markdown matrices are executable data; the parser only supplies precedence.
// Countku's tables are the language.  The parser only supplies precedence and state.
const wordGroups = [
  [1, `a add and base by cube cubed e eight fifth first five for four fourth
       from half halved ninth nth of oh on one pi plus point root shit sine sixth
       square squared sum tan ten tenth the third three times to total twelfth
       twice two type with zed mod six nine log an twelve`],
  [2, `after added adding cosine double doubled effect fourteen fifteen halving
       minus over performed power product quadratic quartic quintic secant septic
       sextic seven thirteen thirty forty fifty sixty eighty ninety tangent tripled
       tripling twenty under using zero cubic octic nonic decic natural value
       hundred thousand million billion subtract thirteen fourteen fifteen sixteen
       eighteen nineteen thirteenth number second seventh trillion`],
  [3, `absolute arccosine arctangent addition decadic difference divided division
       duodecic eleven executed hexadic influence inverse modulo nonary octadic
       pentadic quadrantal quinary senary sextantal subtracted subtracting
       subtraction tetradic tetragonal tessaric thirtieth fortieth fiftieth
       sixtieth quadrupled quadrupling seventeenth twentieth quadratic seventy
       seventeen eleventh`],
  [4, `cosecant cotangent dodecadic enneadic heptadic heptagonal hendecadic
       logarithm multiplied multiplying octonary pentagonal quadrillion septenary
       seventieth eightieth ninetieth undergoing undecic undenary`],
  [5, `dodecagonal duodenary hendecagonal multiplication undecagonal`],
  [6, `duodecagonal`]
];

const SYLLABLES = new Map();
for (const [count, source] of wordGroups) {
  for (const word of source.trim().split(/\s+/)) SYLLABLES.set(word, count);
}

const CARDINALS = new Map([
  [`zero`, 0], [`zed`, 0], [`one`, 1], [`two`, 2], [`three`, 3], [`four`, 4],
  [`five`, 5], [`six`, 6], [`seven`, 7], [`eight`, 8], [`nine`, 9], [`ten`, 10],
  [`eleven`, 11], [`twelve`, 12], [`thirteen`, 13], [`fourteen`, 14],
  [`fifteen`, 15], [`sixteen`, 16], [`seventeen`, 17], [`eighteen`, 18],
  [`nineteen`, 19], [`twenty`, 20], [`thirty`, 30], [`forty`, 40],
  [`fifty`, 50], [`sixty`, 60], [`seventy`, 70], [`eighty`, 80], [`ninety`, 90]
]);

const SCALES = new Map([
  [`hundred`, 100], [`thousand`, 1e3], [`million`, 1e6], [`billion`, 1e9],
  [`trillion`, 1e12], [`quadrillion`, 1e15]
]);

const ordinalRows = [
  [0, `zeroth`],
  [1, `first`],
  [2, `second half quadratic square`],
  [3, `third cubic`],
  [4, `fourth quartic quadrantal tetragonal tetradic tessaric`],
  [5, `fifth quintic quinary pentagonal pentadic`],
  [6, `sixth sextic senary hexagonal hexadic sextantal`],
  [7, `seventh septic septenary heptagonal heptadic`],
  [8, `eighth octic octonary octagonal octadic`],
  [9, `ninth nonic nonary enneadic`],
  [10, `tenth decic denary decadic`],
  [11, `eleventh undecic undenary hendecadic hendecagonal undecagonal`],
  [12, `twelfth duodecic duodenary dodecagonal dodecadic duodecagonal`],
  [13, `thirteenth`],
  [14, `fourteenth`], [15, `fifteenth`], [16, `sixteenth`],
  [17, `seventeenth`], [18, `eighteenth`], [19, `nineteenth`],
  [20, `twentieth`], [30, `thirtieth`], [40, `fortieth`],
  [50, `fiftieth`], [60, `sixtieth`], [70, `seventieth`],
  [80, `eightieth`], [90, `ninetieth`]
];
const ORDINALS = new Map(
  ordinalRows.flatMap(([value, source]) =>
    source.split(/\s+/).map(word => [word, value])
  )
);

// Words used by the operator matrix but absent from the base/ordinal tables.
for (const [word, count] of [
  [`arcsine`, 2], [`arccosine`, 3], [`arctangent`, 3], [`cosecant`, 3],
  [`cotangent`, 3], [`denary`, 3], [`doubled`, 2], [`eighteen`, 2],
  [`eighteenth`, 2], [`eighth`, 1], [`euler's`, 3], [`fifteenth`, 2], [`fourteenth`, 2],
  [`heptadic`, 3], [`hexagonal`, 3], [`nineteenth`, 2], [`octagonal`, 3],
  [`quadrupled`, 3], [`seventeenth`, 3], [`sixteenth`, 2], [`twelfth`, 1],
  [`undecic`, 3], [`undenary`, 4], [`zeroth`, 2]
]) SYLLABLES.set(word, count);

const T = Object.freeze({
  ROOT2: `@root:2`, ROOT3: `@root:3`, ROOT_OF: `@root-of`,
  POWER_OF: `@power-of`, POW: `@pow`, LN: `@ln`, LOG10: `@log:10`,
  LOG_BASE: `@log-base`, OF: `@of`, ABS: `@abs`, INV: `@inv`,
  HALF: `@half`, DOUBLE: `@double`, TWICE: `@twice`,
  SUM: `@sum`, PRODUCT: `@product`,
  HALVED: `@scale:.5`, DOUBLED: `@scale:2`,
  TRIPLED: `@scale:3`, QUADRUPLED: `@scale:4`,
  SIN: `@sin`, COS: `@cos`, TAN: `@tan`, SEC: `@sec`, CSC: `@csc`,
  COT: `@cot`, ASIN: `@asin`, ACOS: `@acos`, ATAN: `@atan`,
  FLIP_SUB: `@flip:-`, FLIP_DIV: `@flip:/`, AFTER: `@after`, E: `@e`
});

const phraseRows = [
  [`under the influence of division from`, T.FLIP_DIV],
  [`subtracted from`, T.FLIP_SUB],
  [`subtracted by`, `-`],
  [`added to`, `+`],
  [`added with`, `+`],
  [`to the natural logarithm of`, `@pow-ln`],
  [`to the natural log of`, `@pow-ln`],
  [`to the logarithm of`, `@pow-log`],
  [`to the log of`, `@pow-log`],
  [`natural logarithm of`, T.LN],
  [`absolute value of`, T.ABS],
  [`with undergoing quadrupling`, T.QUADRUPLED],
  [`undergoing with quadrupling`, T.QUADRUPLED],
  [`with undergoing tripling`, T.TRIPLED],
  [`undergoing with tripling`, T.TRIPLED],
  [`with undergoing doubling`, T.DOUBLED],
  [`undergoing with doubling`, T.DOUBLED],
  [`with undergoing halving`, T.HALVED],
  [`undergoing with halving`, T.HALVED],
  [`under the influence of`, null],
  [`to the power of`, T.POW],
  [`arccosine of`, T.ACOS], [`arctangent of`, T.ATAN],
  [`natural log of`, T.LN], [`cube root of`, T.ROOT3],
  [`square root of`, T.ROOT2], [`the influence of`, null],
  [`cosecant of`, T.CSC], [`cotangent of`, T.COT],
  [`undergoing quadrupling`, T.QUADRUPLED],
  [`undergoing tripling`, T.TRIPLED],
  [`undergoing doubling`, T.DOUBLED],
  [`undergoing halving`, T.HALVED],
  [`under quadrupling`, T.QUADRUPLED], [`under tripling`, T.TRIPLED],
  [`under doubling`, T.DOUBLED], [`under halving`, T.HALVED],
  [`logarithm of`, T.LOG10], [`a total of`, null],
  [`an effect of`, null], [`the number`, null],
  [`multiplied by`, `*`], [`divided over`, `/`], [`divided by`, `/`],
  [`arcsine of`, T.ASIN], [`cosine of`, T.COS], [`tangent of`, T.TAN],
  [`secant of`, T.SEC], [`inverse of`, T.INV],
  [`log base`, T.LOG_BASE], [`log of`, T.LOG10],
  [`root of`, T.ROOT_OF], [`power of`, T.POWER_OF],
  [`half of`, T.HALF], [`euler's number`, T.E],
  [`product of`, T.PRODUCT], [`sum of`, T.SUM],
  [`sine of`, T.SIN], [`type shit`, null],
  [`to power of`, T.POW], [`after`, T.AFTER],
  [`adding`, null], [`subtracting`, null]
];

// Table 4 is a Cartesian grammar, not a list of bespoke cases.
const connectors = [``, `using`, `with`, `by`, `undergoing`, `under`,
  `using with`, `with using`, `with undergoing`, `undergoing with`];
const nounRows = [
  [`addition`, [``, `to`, `with`, `of`], `+`],
  [`subtraction`, [``, `with`, `of`, `by`], `-`],
  [`subtraction`, [`from`], T.FLIP_SUB],
  [`multiplication`, [``, `with`, `by`, `of`], `*`],
  [`division`, [``, `with`, `by`, `of`, `from`], `/`]
];
for (const connector of connectors) {
  for (const article of [``, `the`]) {
    for (const [noun, tails, token] of nounRows) {
      for (const tail of tails) {
        const phrase = [connector, article, noun, tail].filter(Boolean).join(` `);
        phraseRows.push([phrase, token]);
      }
    }
  }
}

const PHRASES = phraseRows
  .map(([phrase, token]) => [phrase.split(` `), token])
  .sort((a, b) => b[0].length - a[0].length);

function rawWords(source) {
  return source
    .replace(/[’]/g, `'`)
    .toLowerCase()
    .replace(/([/])/g, ` $1 `)
    .replace(/[,.!?;:()[\]{}"]/g, ` `)
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

function semanticTokens(words) {
  const singles = new Map([
    [`plus`, `+`], [`minus`, `-`], [`times`, `*`], [`over`, `/`],
    [`modulo`, `%`], [`mod`, `%`]
  ]);
  const out = [];
  for (let i = 0; i < words.length;) {
    if (words[i] === `/`) { i++; continue; }
    let hit = null;
    for (const row of PHRASES) {
      const [pattern] = row;
      if (pattern.every((word, offset) => words[i + offset] === word)) {
        hit = row;
        break;
      }
    }
    if (!hit) {
      out.push(singles.get(words[i]) || words[i]);
      i++;
      continue;
    }
    if (hit[1] !== null) out.push(hit[1]);
    i += hit[0].length;
  }
  return out;
}

const N = value => ({ t: `n`, v: String(value) });
const C = value => ({ t: `c`, v: value });
const U = (op, arg, degree) => ({ t: `u`, o: op, a: arg, d: degree });
const B = (op, left, right, implicit = false) =>
  ({ t: `b`, o: op, a: left, b: right, i: implicit });

class CountkuSyntaxError extends Error {
  constructor(message, token = null) {
    super(token ? `${message} near “${token}”` : message);
    this.name = `CountkuSyntaxError`;
  }
}

class CountkuParser {
  constructor(tokens, state) {
    this.tokens = tokens;
    this.state = state;
    this.i = 0;
  }

  peek(offset = 0) { return this.tokens[this.i + offset]; }
  take() { return this.tokens[this.i++]; }
  match(token) {
    if (this.peek() !== token) return false;
    this.i++;
    return true;
  }

  parse() {
    if (!this.tokens.length) throw new CountkuSyntaxError(`No mathematical terms remain`);
    const ast = this.expression(0);
    while (this.match(T.AFTER)) {}
    if (this.i !== this.tokens.length) {
      throw new CountkuSyntaxError(`Unexpected word`, this.peek());
    }
    return ast;
  }

  expression(minPrecedence) {
    let left = this.prefix();
    for (;;) {
      while (this.match(T.AFTER)) {}

      const ordinalPower = this.readPostfixOrdinalPower();
      if (ordinalPower !== null) {
        left = U(`root-power`, left, ordinalPower);
        continue;
      }

      if (this.match(`@pow-ln`)) {
        left = B(`^`, left, U(`ln`, this.prefix()));
        continue;
      }
      if (this.match(`@pow-log`)) {
        left = B(`^`, left, this.logarithm(this.prefix()));
        continue;
      }

      const postfix = new Map([
        [`squared`, [`root-power`, 2]], [`cubed`, [`root-power`, 3]],
        [`halved`, [`scale`, 0.5]], [`doubled`, [`scale`, 2]],
        [`tripled`, [`scale`, 3]], [`quadrupled`, [`scale`, 4]],
        [T.HALVED, [`scale`, 0.5]], [T.DOUBLED, [`scale`, 2]],
        [T.TRIPLED, [`scale`, 3]], [T.QUADRUPLED, [`scale`, 4]]
      ]).get(this.peek());
      if (postfix) {
        this.take();
        left = U(postfix[0], left, postfix[1]);
        continue;
      }

      let op = this.peek();
      let implicit = false;
      if (!new Set([`+`, `-`, `*`, `/`, `%`, T.POW, T.FLIP_SUB, T.FLIP_DIV]).has(op)) {
        if (!this.atomStarts()) break;
        op = `*`;
        implicit = true;
      }

      const precedence = op === T.POW ? 30 :
        (op === `*` || op === `/` || op === `%` || op === T.FLIP_DIV) ? 20 : 10;
      if (precedence < minPrecedence) break;
      if (!implicit) this.take();

      const right = this.expression(precedence + (op === T.POW ? 0 : 1));
      if (op === T.FLIP_SUB) left = B(`-`, right, left);
      else if (op === T.FLIP_DIV) left = B(`/`, right, left);
      else left = B(op === T.POW ? `^` : op, left, right, implicit);
    }
    return left;
  }

  prefix() {
    while (this.peek() === `the` &&
      (this.atomStarts(1) || ORDINALS.has(this.peek(1)))) this.take();

    if (this.match(`-`)) return U(`neg`, this.prefix());
    if (this.match(`add`)) {
      const added = this.prefix();
      if (!this.match(`to`)) throw new CountkuSyntaxError(`“add” requires “to”`, this.peek());
      return B(`+`, this.prefix(), added);
    }
    if (this.match(`subtract`)) {
      const subtracted = this.prefix();
      if (!this.match(`from`)) throw new CountkuSyntaxError(`“subtract” requires “from”`, this.peek());
      return B(`-`, this.prefix(), subtracted);
    }

    const fractionalRoot = this.readFractionalRoot();
    if (fractionalRoot) return fractionalRoot;

    if (this.match(T.SUM)) return B(`+`, this.prefix(), this.prefix());
    if (this.match(T.PRODUCT)) return B(`*`, this.prefix(), this.prefix());

    const token = this.peek();
    const fixedPrefixes = new Map([
      [T.ROOT2, [`root`, 2]], [T.ROOT3, [`root`, 3]],
      [T.LN, [`ln`]], [T.LOG10, [`log`, 10]], [T.ABS, [`abs`]],
      [T.INV, [`inverse`]], [T.HALF, [`scale`, 0.5]],
      [T.DOUBLE, [`scale`, 2]], [T.TWICE, [`scale`, 2]],
      [T.SIN, [`sin`]], [T.COS, [`cos`]], [T.TAN, [`tan`]],
      [T.SEC, [`sec`]], [T.CSC, [`csc`]], [T.COT, [`cot`]],
      [T.ASIN, [`asin`]], [T.ACOS, [`acos`]], [T.ATAN, [`atan`]]
    ]);
    if (token === T.LOG10) {
      this.take();
      return this.logarithm(this.prefix());
    }
    if (fixedPrefixes.has(token)) {
      this.take();
      const [op, degree] = fixedPrefixes.get(token);
      return U(op, this.prefix(), degree);
    }

    if (this.match(T.LOG_BASE)) {
      const base = this.prefix();
      if (!this.match(T.OF) && !this.match(`of`)) {
        throw new CountkuSyntaxError(`“log base” requires “of”`, this.peek());
      }
      return { t: `log`, a: this.prefix(), b: base };
    }

    const ordinal = this.readOrdinalOperator();
    if (ordinal) {
      const [degree, operator] = ordinal;
      const argument = this.prefix();
      return operator === `ordinal-log`
        ? { t: `log`, a: argument, b: N(degree) }
        : U(operator, argument, degree);
    }

    if (this.match(`double`)) return U(`scale`, this.prefix(), 2);
    if (this.match(`twice`)) return U(`scale`, this.prefix(), 2);
    if (this.match(T.E)) return C(`e`);
    if (this.match(`e`)) return C(`e`);
    if (this.match(`pi`)) return C(`pi`);

    if (CARDINALS.has(token) || SCALES.has(token) || token === `a` || token === `point`) {
      return this.number();
    }

    throw new CountkuSyntaxError(`Expected a number or function`, token);
  }

  logarithm(argument) {
    if (!this.match(`base`)) return U(`log`, argument);
    return { t: `log`, a: argument, b: this.prefix() };
  }

  readFractionalRoot() {
    const start = this.i;
    if (this.peek() !== `a` && this.peek() !== `one`) return null;
    this.take();
    if (this.match(T.HALF)) return U(`root`, this.prefix(), 2);
    for (let ofIndex = this.i + 1; ofIndex < Math.min(this.tokens.length, this.i + 8); ofIndex++) {
      if (this.tokens[ofIndex] !== `of`) continue;
      const degree = parseOrdinalWords(this.tokens.slice(this.i, ofIndex));
      if (degree === null) break;
      this.i = ofIndex + 1;
      return U(`root`, this.prefix(), degree);
    }
    this.i = start;
    return null;
  }

  readOrdinalOperator() {
    const start = this.i;
    if (this.match(`the`)) {}
    for (let trigger = this.i + 1; trigger < Math.min(this.tokens.length, this.i + 10); trigger++) {
      const operator = this.tokens[trigger];
      if (operator !== T.ROOT_OF && operator !== T.POWER_OF && operator !== T.LOG10) continue;
      const degree = parseOrdinalWords(this.tokens.slice(this.i, trigger));
      if (degree === null) continue;
      this.i = trigger + 1;
      return [degree, operator === T.ROOT_OF ? `root` :
        operator === T.POWER_OF ? `root-power` : `ordinal-log`];
    }
    this.i = start;
    return null;
  }

  readPostfixOrdinalPower() {
    const start = this.i;
    if (!this.match(`to`)) return null;
    this.match(`the`);
    for (let trigger = this.i + 1; trigger < Math.min(this.tokens.length, this.i + 10); trigger++) {
      if (this.tokens[trigger] !== `power`) continue;
      const degree = parseOrdinalWords(this.tokens.slice(this.i, trigger));
      if (degree === null) break;
      this.i = trigger + 1;
      this.match(`of`);
      return degree;
    }
    this.i = start;
    return null;
  }

  ordinalOperatorAhead(index = this.i) {
    for (let trigger = index + 1; trigger < Math.min(this.tokens.length, index + 10); trigger++) {
      if (this.tokens[trigger] !== T.ROOT_OF && this.tokens[trigger] !== T.POWER_OF &&
          this.tokens[trigger] !== T.LOG10) continue;
      return parseOrdinalWords(this.tokens.slice(index, trigger)) !== null;
    }
    return false;
  }

  atomStarts(offset = 0) {
    const token = this.peek(offset);
    if (!token) return false;
    // “the” is an optional prefix, never a silent binary operator.  Prefix()
    // consumes it at the beginning of an atom; adjacency such as “four the
    // five” must not become accidental implicit multiplication.
    if (token === `the`) return false;
    if (this.ordinalOperatorAhead(this.i + offset)) return true;
    return CARDINALS.has(token) || SCALES.has(token) ||
      new Set([
        `a`, `point`, `-`, `add`, `subtract`, `double`, `twice`, `e`, `pi`,
        T.ROOT2, T.ROOT3, T.LN, T.LOG10, T.LOG_BASE, T.ABS, T.INV, T.HALF,
        T.DOUBLE, T.TWICE, T.SIN, T.COS, T.TAN, T.SEC, T.CSC, T.COT,
        T.ASIN, T.ACOS, T.ATAN, T.E, T.SUM, T.PRODUCT
      ]).has(token);
  }

  number() {
    let total = 0;
    let group = 0;
    let saw = false;
    let lastClass = null;
    let groupHadHundred = false;
    let groupAnd = false;

    const finishGroup = position => {
      if (groupHadHundred) this.state.and(position, groupAnd);
      groupHadHundred = false;
      groupAnd = false;
    };

    while (this.i < this.tokens.length) {
      const word = this.peek();
      if (word === `a` && this.peek(1) === `hundred`) {
        group += 1;
        saw = true;
        lastClass = `one`;
        this.take();
        continue;
      }
      if (word === `oh`) {
        if (!saw) throw new CountkuSyntaxError(`“oh” is only legal after “point”`, word);
        break;
      }
      if (word === `and`) {
        if (!saw || (lastClass !== `hundred` && lastClass !== `high`)) break;
        groupAnd = true;
        lastClass = `and`;
        this.take();
        continue;
      }
      if (word === `point`) break;
      if (SCALES.has(word)) {
        const scale = SCALES.get(word);
        if (scale === 100) {
          if (!saw) group = 1;
          else if (![`one`, `teen`, `ten`, `tens`].includes(lastClass)) {
            throw new CountkuSyntaxError(`Invalid number before “hundred”`, word);
          }
          group = (group || 1) * 100;
          groupHadHundred = true;
          saw = true;
          lastClass = `hundred`;
        } else {
          const position = Math.round(Math.log10(scale) / 3);
          finishGroup(position);
          total += (group || 1) * scale;
          group = 0;
          saw = true;
          lastClass = `high`;
        }
        this.take();
        continue;
      }
      if (!CARDINALS.has(word)) break;
      if (saw && this.ordinalOperatorAhead()) break;

      const value = CARDINALS.get(word);
      const cls = value < 10 ? `one` : value === 10 ? `ten` : value < 20 ? `teen` : `tens`;
      const allowed = !lastClass || lastClass === `hundred` || lastClass === `high` ||
        lastClass === `and` || (lastClass === `tens` && cls === `one`);
      if (!allowed) {
        throw new CountkuSyntaxError(`Invalid cardinal composition`, word);
      }
      group += value;
      saw = true;
      lastClass = cls;
      this.take();
    }

    if (!saw && this.peek() !== `point`) {
      throw new CountkuSyntaxError(`Expected a number`, this.peek());
    }

    finishGroup(0);
    let literal = String(total + group);
    if (this.match(`point`)) {
      let digits = ``;
      while (this.i < this.tokens.length) {
        const word = this.peek();
        if (word === `oh` || word === `zero` || word === `zed`) {
          digits += `0`;
          this.take();
        } else if (CARDINALS.has(word) && CARDINALS.get(word) >= 1 && CARDINALS.get(word) <= 9) {
          digits += String(CARDINALS.get(word));
          this.take();
        } else if (word === `ten`) {
          digits += `10`;
          this.take();
        } else if (CARDINALS.has(word) || SCALES.has(word) || ORDINALS.has(word)) {
          throw new CountkuSyntaxError(`Only digits or “ten” may follow “point”`, word);
        } else break;
      }
      if (!digits) throw new CountkuSyntaxError(`“point” requires decimal digits`, this.peek());
      literal += `.${digits}`;
    }
    return N(literal);
  }
}

function parseOrdinalWords(words) {
  if (!words.length || words.some(word => word.startsWith(`@`))) return null;
  if (words.length === 1 && ORDINALS.has(words[0])) return ORDINALS.get(words[0]);
  const last = words.at(-1);
  if (!ORDINALS.has(last)) return null;
  const tail = ORDINALS.get(last);
  if (words.length === 2 && CARDINALS.has(words[0]) && CARDINALS.get(words[0]) >= 20 &&
      CARDINALS.get(words[0]) % 10 === 0 && tail < 10) {
    return CARDINALS.get(words[0]) + tail;
  }
  return null;
}

function renderJs(node) {
  if (node.t === `n`) return node.v;
  if (node.t === `c`) return node.v === `pi` ? `Math.PI` : `Math.E`;
  if (node.t === `log`) return `(Math.log(${renderJs(node.a)})/Math.log(${renderJs(node.b)}))`;
  if (node.t === `b`) {
    const a = renderJs(node.a), b = renderJs(node.b);
    return node.o === `^` ? `Math.pow(${a},${b})` : `(${a}${node.o}${b})`;
  }
  const a = renderJs(node.a);
  if (node.o === `root`) return `Math.pow(${a},1/${node.d})`;
  if (node.o === `root-power`) return `Math.pow(${a},${node.d})`;
  if (node.o === `scale`) return `(${node.d}*${a})`;
  if (node.o === `inverse`) return `(1/${a})`;
  if (node.o === `neg`) return `(-${a})`;
  const functions = {
    ln: `Math.log`, log: `Math.log10`, abs: `Math.abs`,
    sin: `Math.sin`, cos: `Math.cos`, tan: `Math.tan`,
    asin: `Math.asin`, acos: `Math.acos`, atan: `Math.atan`
  };
  if (functions[node.o]) return `${functions[node.o]}(${a})`;
  if (node.o === `sec`) return `(1/Math.cos(${a}))`;
  if (node.o === `csc`) return `(1/Math.sin(${a}))`;
  if (node.o === `cot`) return `(1/Math.tan(${a}))`;
  throw new CountkuSyntaxError(`Unknown AST operator “${node.o}”`);
}

function evaluateAst(node) {
  if (node.t === `n`) return Number(node.v);
  if (node.t === `c`) return node.v === `pi` ? Math.PI : Math.E;
  if (node.t === `log`) return Math.log(evaluateAst(node.a)) / Math.log(evaluateAst(node.b));
  if (node.t === `b`) {
    const a = evaluateAst(node.a), b = evaluateAst(node.b);
    return ({ "+": () => a + b, "-": () => a - b, "*": () => a * b,
      "/": () => a / b, "%": () => a % b, "^": () => a ** b })[node.o]();
  }
  const a = evaluateAst(node.a);
  if (node.o === `root`) return a ** (1 / node.d);
  if (node.o === `root-power`) return a ** node.d;
  if (node.o === `scale`) return node.d * a;
  if (node.o === `inverse`) return 1 / a;
  if (node.o === `neg`) return -a;
  if (node.o === `ln`) return Math.log(a);
  if (node.o === `log`) return Math.log10(a);
  if (node.o === `abs`) return Math.abs(a);
  if (node.o === `sin`) return Math.sin(a);
  if (node.o === `cos`) return Math.cos(a);
  if (node.o === `tan`) return Math.tan(a);
  if (node.o === `sec`) return 1 / Math.cos(a);
  if (node.o === `csc`) return 1 / Math.sin(a);
  if (node.o === `cot`) return 1 / Math.tan(a);
  if (node.o === `asin`) return Math.asin(a);
  if (node.o === `acos`) return Math.acos(a);
  if (node.o === `atan`) return Math.atan(a);
  throw new CountkuSyntaxError(`Unknown AST operator “${node.o}”`);
}

function renderLatex(node, parent = 0) {
  if (node.t === `n`) return node.v;
  if (node.t === `c`) return node.v === `pi` ? `\\pi` : `e`;
  if (node.t === `log`) {
    return `\\log_{${renderLatex(node.b)}}\\!\\left(${renderLatex(node.a)}\\right)`;
  }
  if (node.t === `b`) {
    if (node.o === `/`) return `\\frac{${renderLatex(node.a)}}{${renderLatex(node.b)}}`;
    if (node.o === `^`) return `{${renderLatex(node.a, 30)}}^{${renderLatex(node.b)}}`;
    const precedence = node.o === `+` || node.o === `-` ? 10 : 20;
    const symbol = node.o === `*` ? (node.i ? `\\,` : `\\cdot `) :
      node.o === `%` ? `\\bmod ` : node.o;
    const body = `${renderLatex(node.a, precedence)}${symbol}${renderLatex(node.b, precedence + 1)}`;
    return precedence < parent ? `\\left(${body}\\right)` : body;
  }
  const a = renderLatex(node.a);
  if (node.o === `root`) {
    return node.d === 2 ? `\\sqrt{${a}}` : `\\sqrt[${node.d}]{${a}}`;
  }
  if (node.o === `root-power`) return `{${a}}^{${node.d}}`;
  if (node.o === `scale`) return node.d === 0.5 ? `\\frac{${a}}{2}` : `${node.d}\\cdot ${a}`;
  if (node.o === `inverse`) return `\\frac{1}{${a}}`;
  if (node.o === `neg`) return `-${a}`;
  const names = {
    ln: `ln`, log: `log`, abs: `operatorname{abs}`, sin: `sin`, cos: `cos`,
    tan: `tan`, sec: `sec`, csc: `csc`, cot: `cot`, asin: `arcsin`,
    acos: `arccos`, atan: `arctan`
  };
  return `\\${names[node.o]}\\!\\left(${a}\\right)`;
}

class CountkuConverter {
  constructor() { this.resetVariants(); }
  resetVariants() {
    this.locks = { zero: null, multiply: null, euler: null, and: {} };
    this.last = null;
  }
  getSyllables(word) { return SYLLABLES.get(word.toLowerCase()) ?? null; }
  tokenize(source) { return semanticTokens(rawWords(source)); }

  candidate(source) {
    const words = rawWords(source).filter(word => word !== `/`);
    const values = { zero: null, multiply: null, euler: null, and: {} };
    const locks = this.locks;
    const select = (group, choice) => {
      if (values[group] && values[group] !== choice) {
        throw new CountkuSyntaxError(
          `Variant conflict: “${values[group]}” and “${choice}” cannot share a Countku`
        );
      }
      if (this.locks[group] && this.locks[group] !== choice) {
        throw new CountkuSyntaxError(
          `Variant lock: this run uses “${this.locks[group]}”, not “${choice}”`
        );
      }
      values[group] = choice;
    };
    for (let i = 0; i < words.length; i++) {
      const word = words[i];
      if ([`zero`, `zed`, `oh`].includes(word)) select(`zero`, word);
      if (word === `times`) select(`multiply`, `times`);
      if (word === `multiplied`) select(`multiply`, `multiplied by`);
      if (word === `e`) select(`euler`, `e`);
      if (word === `euler's` && words[i + 1] === `number`) {
        select(`euler`, `euler's number`);
      }
    }
    return {
      values,
      and(position, enabled) {
        const key = String(position);
        if (key in values.and && values.and[key] !== enabled) {
          throw new CountkuSyntaxError(`AndMatrix conflict at 10^${position * 3}`);
        }
        if (key in locks.and && locks.and[key] !== enabled) {
          throw new CountkuSyntaxError(`AndMatrix lock at 10^${position * 3}`);
        }
        values.and[key] = enabled;
      }
    };
  }

  analyze(source) {
    try {
      const candidate = this.candidate(source);
      const tokens = this.tokenize(source);
      const ast = new CountkuParser(tokens, candidate).parse();
      const value = evaluateAst(ast);
      if (!Number.isFinite(value)) throw new CountkuSyntaxError(`The expression is not finite`);
      const result = {
        ast, tokens, expr: renderJs(ast), latex: renderLatex(ast), value,
        variants: candidate.values
      };
      this.last = result;
      return result;
    } catch (error) {
      return { error: error.message };
    }
  }

  convertPhrase(source) {
    const result = this.analyze(source);
    return result.error ? result : result.expr;
  }

  commit(result = this.last) {
    if (!result || result.error) return;
    for (const group of [`zero`, `multiply`, `euler`]) {
      if (result.variants[group]) this.locks[group] = result.variants[group];
    }
    Object.assign(this.locks.and, result.variants.and);
  }
}

class HaikuValidator {
  constructor(converter) { this.converter = converter; }
  validate(source) {
    const words = rawWords(source);
    if (!words.length) return { isHaiku: false, error: `Empty input`, lines: [] };
    const explicit = words.includes(`/`);
    const targets = [5, 7, 5];
    const lines = [{ words: [], syllables: 0 }];

    for (const original of words) {
      if (original === `/`) {
        if (!explicit || lines.at(-1).words.length === 0 || lines.length === 3) {
          return { isHaiku: false, error: `Invalid explicit line break`, lines };
        }
        lines.push({ words: [], syllables: 0 });
        continue;
      }
      if (original.includes(`-`)) {
        return { isHaiku: false, error: `Words are indivisible: “${original}”`, lines };
      }
      const syllables = this.converter.getSyllables(original);
      if (syllables === null) {
        return { isHaiku: false, error: `Unknown word: “${original}”`, lines };
      }

      let line = lines.at(-1);
      const target = targets[lines.length - 1];
      if (!explicit && line.syllables === target && lines.length < 3) {
        lines.push({ words: [], syllables: 0 });
        line = lines.at(-1);
      }
      const activeTarget = targets[lines.length - 1];
      if (line.syllables + syllables > activeTarget) {
        return {
          isHaiku: false,
          error: `“${original}” crosses line ${lines.length}: ${line.syllables}+${syllables}>${activeTarget}`,
          lines
        };
      }
      line.words.push(original);
      line.syllables += syllables;
    }

    const exact = lines.length === 3 &&
      lines.every((line, index) => line.syllables === targets[index]);
    const error = exact ? null :
      lines.length !== 3 ? `Expected 3 lines (5-7-5), got ${lines.length}` :
      lines.map((line, i) => `${line.syllables}/${targets[i]}`).join(` · `);
    return { isHaiku: exact, error, lines };
  }
}

const countkuConverter = new CountkuConverter();
const haikuValidator = new HaikuValidator(countkuConverter);

export {
  CountkuConverter,
  CountkuParser,
  CountkuSyntaxError,
  HaikuValidator,
  countkuConverter,
  evaluateAst,
  haikuValidator,
  parseOrdinalWords,
  rawWords,
  renderJs,
  renderLatex,
  semanticTokens
};
