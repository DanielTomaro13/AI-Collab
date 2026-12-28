import type { ProviderId } from '../src/shared/types.js';

/**
 * What Auto should do with a prompt when three providers are healthy:
 * - `single`: one model answers.
 * - `ask`: the heuristic must not be confident, so the classifier decides; with no classifier, one model answers.
 * - `team`: any multi-agent mode.
 * - a run mode: that multi-agent mode.
 */
export type ExpectedRoute = 'single' | 'ask' | 'team' | 'council' | 'parallel' | 'relay' | 'collaborate';

export interface LabelledPrompt {
  group:
    | 'everyday'
    | 'writing'
    | 'code'
    | 'logs'
    | 'translation'
    | 'non-english'
    | 'follow-up'
    | 'team-request'
    | 'large-task'
    | 'declined-team';
  prompt: string;
  expect: ExpectedRoute;
  /** Provider that answered the previous single-model turn in the thread. */
  last?: ProviderId;
}

const lines = (...parts: string[]): string => parts.join('\n');

export const AUTO_PROMPTS: LabelledPrompt[] = [
  // Everyday questions
  { group: 'everyday', expect: 'single', prompt: 'How much council tax would I pay on a band D house in Leeds?' },
  { group: 'everyday', expect: 'single', prompt: 'When is the next presidential debate?' },
  { group: 'everyday', expect: 'single', prompt: 'What are the main features of Gothic architecture?' },
  { group: 'everyday', expect: 'single', prompt: 'Explain the trade-offs between a fixed and a variable rate mortgage.' },
  {
    group: 'everyday',
    expect: 'single',
    prompt: lines("What's missing from my taco shopping list?", '- tortillas', '- ground beef', '- salsa', '- limes'),
  },
  { group: 'everyday', expect: 'single', prompt: 'Compare the iPhone 15 and iPhone 16 for someone who mostly takes photos.' },
  { group: 'everyday', expect: 'single', prompt: 'How do I collaborate with a coworker in Google Docs without them seeing my comments?' },
  { group: 'everyday', expect: 'single', prompt: 'My kids debate this every night: is a tomato a fruit or a vegetable?' },
  { group: 'everyday', expect: 'single', prompt: 'Should I get a second opinion before having my wisdom teeth out?' },
  { group: 'everyday', expect: 'single', prompt: 'Why do the tendons and muscles in the hand work together so precisely?' },
  { group: 'everyday', expect: 'single', prompt: "How do I get everyone's opinion in a meeting when two people do all the talking?" },
  {
    group: 'everyday',
    expect: 'single',
    prompt:
      "I've been offered a job in Denver that pays about fifteen percent more than what I make now, but my partner " +
      'just started a new role here and our daughter is halfway through second grade. The company says I could work ' +
      'remotely for the first six months and then they would want me in the office three days a week. We own our ' +
      'house and the mortgage rate is much lower than anything we could get today, so selling would hurt. My current ' +
      'manager is supportive but there is no obvious promotion for at least two years. I keep going back and forth ' +
      'and I am losing sleep over it. How would you think this through, and what would you want to know before saying yes or no?',
  },
  { group: 'everyday', expect: 'single', prompt: 'What should I pack for 4 days in Lisbon in October?' },
  { group: 'everyday', expect: 'single', prompt: 'Is it safe to eat chicken that was left out for three hours?' },
  {
    group: 'everyday',
    expect: 'single',
    prompt: lines('Plan a week of dinners:', '1. two vegetarian nights', '2. something that uses leftover chicken', '3. nothing with nuts'),
  },

  // Writing help
  {
    group: 'writing',
    expect: 'single',
    prompt: lines(
      'Proofread this email:',
      '',
      'Hi Sam,',
      '',
      'Two things before Friday:',
      '- the invoice total is still wrong',
      '- the room booking needs moving to 3pm',
      '',
      'Thanks,',
      'Alex',
    ),
  },
  {
    group: 'writing',
    expect: 'single',
    prompt: 'Rewrite this to sound friendlier: "Per my last email, the report was due on Monday and I have still not received it."',
  },
  {
    group: 'writing',
    expect: 'single',
    prompt: lines(
      'Summarize this article in three bullet points:',
      '',
      'The city council voted on Tuesday night to approve the redesign of the old harbour district, ending a debate that had ' +
        'run for almost four years. Supporters said the plan keeps the best of the existing architecture while adding about ' +
        'two hundred homes, a third of them below market rent. Opponents argued that the trade-offs had not been explained ' +
        'clearly and that traffic on the waterfront road would get worse during construction.',
      '',
      'Work is expected to begin in the spring with the removal of two empty warehouses. The developer has agreed to pay for ' +
        'a new pedestrian bridge and to keep the public market open throughout. A final design for the central square will be ' +
        'chosen after a public exhibition in the autumn, and residents have been invited to submit comments until the end of ' +
        'the month. The council said it would publish a progress report every six months.',
    ),
  },
  { group: 'writing', expect: 'single', prompt: 'Write a cover letter for a junior role at an architecture firm. I have two years of drafting experience.' },
  { group: 'writing', expect: 'single', prompt: "Write a two-minute toast for my sister's wedding. She is a nurse and her husband restores old bikes." },
  {
    group: 'writing',
    expect: 'single',
    prompt: lines(
      'Turn these notes into a short status update:',
      '- login bug fixed, shipped Tuesday',
      '- search still slow on big accounts',
      '- hiring paused until January',
    ),
  },
  {
    group: 'writing',
    expect: 'single',
    prompt: lines(
      'Proofread this message to my department:',
      '',
      "Hi all, please work together on the Q3 budget and get everyone's view before Friday. As a team, we need one number.",
    ),
  },
  { group: 'writing', expect: 'single', prompt: 'Write a short speech for a school debate on whether homework should be banned.' },
  { group: 'writing', expect: 'single', prompt: 'Draft a letter asking the council to repair the streetlight on our road.' },

  // Code
  {
    group: 'code',
    expect: 'single',
    prompt: lines(
      'Why does this return undefined?',
      '',
      '```js',
      'function total(items) {',
      '  items.reduce((sum, item) => sum + item.price, 0);',
      '}',
      '```',
    ),
  },
  {
    group: 'code',
    expect: 'single',
    prompt: lines(
      'Refactor this to use async/await:',
      '',
      'function load(id) {',
      '  return fetch("/api/items/" + id)',
      '    .then((res) => res.json())',
      '    .then((body) => {',
      '      cache.set(id, body);',
      '      return body;',
      '    })',
      '    .catch((err) => {',
      '      console.error(err);',
      '      return null;',
      '    });',
      '}',
    ),
  },
  {
    group: 'code',
    expect: 'single',
    prompt: lines(
      'Do a quick security review of this function:',
      '',
      '```python',
      'def get_user(conn, name):',
      '    cur = conn.cursor()',
      '    cur.execute("SELECT * FROM users WHERE name = ?", (name,))',
      '    return cur.fetchone()',
      '```',
    ),
  },
  { group: 'code', expect: 'single', prompt: 'What are the trade-offs between REST and GraphQL for a small internal tool?' },
  { group: 'code', expect: 'single', prompt: 'Explain hexagonal architecture with a short example.' },
  { group: 'code', expect: 'single', prompt: 'Write a production-ready Dockerfile for a Node 22 app.' },
  { group: 'code', expect: 'single', prompt: 'Design and implement a function that merges overlapping intervals.' },
  {
    group: 'code',
    expect: 'single',
    prompt: lines(
      'Write a SQL query that does the following:',
      '1. joins orders to customers',
      '2. keeps only orders from the last 90 days',
      '3. returns total spend per customer, highest first',
    ),
  },
  {
    group: 'code',
    expect: 'single',
    prompt: lines(
      'This test fails about one time in ten. What is flaky about it?',
      '',
      '```ts',
      "it('retries until the queue drains', async () => {",
      '  const queue = new Queue({ concurrency: 2 });',
      '  const seen: number[] = [];',
      '  for (let i = 0; i < 20; i += 1) {',
      '    queue.push(async () => {',
      '      await sleep(Math.random() * 20);',
      '      seen.push(i);',
      '    });',
      '  }',
      '  // - every job runs once',
      '  // - jobs may finish out of order',
      '  // - the architecture of the queue is covered elsewhere',
      '  setTimeout(() => queue.stop(), 100);',
      '  await queue.idle();',
      '  expect(seen).toHaveLength(20);',
      '  expect(new Set(seen).size).toBe(20);',
      '  expect(queue.pending).toBe(0);',
      '  expect(queue.running).toBe(0);',
      '});',
      '```',
    ),
  },
  { group: 'code', expect: 'single', prompt: 'Implement a debounce hook in React with TypeScript types and a test.' },
  { group: 'code', expect: 'single', prompt: 'Rename `collaborate()` to `startTeamRun()` and update the callers.' },

  // Pasted logs and traces
  {
    group: 'logs',
    expect: 'single',
    prompt: lines(
      'What is this telling me?',
      '',
      "TypeError: Cannot read properties of undefined (reading 'map')",
      '    at renderList (/app/src/list.js:42:18)',
      '    at renderPage (/app/src/page.js:17:5)',
      '    at Layer.handle (/app/node_modules/express/lib/router/layer.js:95:5)',
      '    at next (/app/node_modules/express/lib/router/route.js:149:13)',
      '    at Route.dispatch (/app/node_modules/express/lib/router/route.js:119:3)',
      '    at Layer.handle (/app/node_modules/express/lib/router/layer.js:95:5)',
      '    at /app/node_modules/express/lib/router/index.js:284:15',
      '    at Function.process_params (/app/node_modules/express/lib/router/index.js:346:12)',
      '    at next (/app/node_modules/express/lib/router/index.js:280:10)',
      '    at bodyParser (/app/node_modules/body-parser/lib/read.js:137:5)',
    ),
  },
  {
    group: 'logs',
    expect: 'single',
    prompt: lines(
      'Traceback (most recent call last):',
      '  File "/app/main.py", line 88, in <module>',
      '    run()',
      '  File "/app/main.py", line 71, in run',
      '    report = build_report(rows)',
      '  File "/app/report.py", line 23, in build_report',
      '    return sum(r["amount"] for r in rows)',
      '  File "/app/report.py", line 23, in <genexpr>',
      '    return sum(r["amount"] for r in rows)',
      "KeyError: 'amount'",
      '',
      'It worked yesterday. What changed?',
    ),
  },
  {
    group: 'logs',
    expect: 'single',
    prompt: lines(
      'Why does my container keep restarting?',
      '',
      '2026-03-02T09:14:01.220Z INFO  boot: reading config',
      '2026-03-02T09:14:01.377Z INFO  boot: connecting to database',
      '2026-03-02T09:14:06.381Z WARN  db: connect timeout after 5000ms, retrying',
      '2026-03-02T09:14:11.390Z WARN  db: connect timeout after 5000ms, retrying',
      '2026-03-02T09:14:16.402Z ERROR db: giving up after 3 attempts',
      '2026-03-02T09:14:16.403Z ERROR boot: startup failed, exiting with code 1',
      '2026-03-02T09:14:18.011Z INFO  boot: reading config',
      '2026-03-02T09:14:18.149Z INFO  boot: connecting to database',
      '2026-03-02T09:14:23.155Z WARN  db: connect timeout after 5000ms, retrying',
      '2026-03-02T09:14:28.160Z WARN  db: connect timeout after 5000ms, retrying',
      '2026-03-02T09:14:33.171Z ERROR db: giving up after 3 attempts',
    ),
  },
  {
    group: 'logs',
    expect: 'single',
    prompt: lines(
      'npm ERR! code ERESOLVE',
      'npm ERR! ERESOLVE unable to resolve dependency tree',
      'npm ERR!',
      'npm ERR! While resolving: shop@0.4.0',
      'npm ERR! Found: react@19.1.0',
      'npm ERR! node_modules/react',
      'npm ERR!   react@"^19.1.0" from the root project',
      'npm ERR!',
      'npm ERR! Could not resolve dependency:',
      'npm ERR! peer react@"^18.0.0" from react-datepicker@4.8.0',
      'npm ERR! node_modules/react-datepicker',
      'npm ERR!   react-datepicker@"^4.8.0" from the root project',
      'npm ERR!',
      'npm ERR! Fix the upstream dependency conflict, or retry',
      'npm ERR! this command with --force or --legacy-peer-deps',
      'npm ERR! to accept an incorrect (and potentially broken) dependency resolution.',
    ),
  },
  {
    group: 'logs',
    expect: 'single',
    prompt: lines(
      'Write a commit message for this diff:',
      '',
      'diff --git a/src/cart.ts b/src/cart.ts',
      '--- a/src/cart.ts',
      '+++ b/src/cart.ts',
      '@@ -10,7 +10,9 @@ export function cartTotal(cart: Cart): number {',
      '-  return cart.items.reduce((sum, item) => sum + item.price, 0);',
      '+  return cart.items.reduce(',
      '+    (sum, item) => sum + item.price * item.quantity,',
      '+    0,',
      '+  );',
      ' }',
    ),
  },

  // Translation
  { group: 'translation', expect: 'single', prompt: 'Translate "we should work together on this" into Spanish.' },
  { group: 'translation', expect: 'single', prompt: `How do you say "let's debate this" in French?` },
  {
    group: 'translation',
    expect: 'single',
    prompt: lines(
      'Translate this notice into German:',
      '',
      'Dear residents,',
      '- The water will be off on Monday from 9 to 12.',
      '- Please move cars from the front of the building.',
      '- Everyone is welcome at the garden day on Saturday.',
    ),
  },

  // Languages other than English
  { group: 'non-english', expect: 'single', prompt: '¿Cuál es la capital de Australia?' },
  { group: 'non-english', expect: 'single', prompt: 'Rédige un mail pour demander un jour de congé vendredi.' },
  { group: 'non-english', expect: 'single', prompt: 'こんにちは' },
  { group: 'non-english', expect: 'single', prompt: 'Напиши функцию на Python, которая проверяет, является ли строка палиндромом.' },
  { group: 'non-english', expect: 'ask', prompt: '来週の京都旅行に持っていくものを教えてください。' },
  { group: 'non-english', expect: 'ask', prompt: '请大家一起讨论并设计一个支付系统的架构' },
  { group: 'non-english', expect: 'ask', prompt: 'Обсудите все вместе, стоит ли нам переходить на микросервисы.' },
  { group: 'non-english', expect: 'ask', prompt: 'ما هي أفضل طريقة لتعلم البرمجة؟' },
  { group: 'non-english', expect: 'ask', prompt: '이 이메일을 조금 더 정중하게 고쳐 주세요: 내일까지 자료를 보내 주세요.' },
  { group: 'non-english', expect: 'ask', prompt: 'Trabajen juntos en un plan de migración de la base de datos y denme una sola respuesta.' },

  // Short follow-ups in a thread one model has been answering
  { group: 'follow-up', expect: 'single', last: 'grok', prompt: 'Can you expand on that?' },
  { group: 'follow-up', expect: 'single', last: 'grok', prompt: 'Why?' },
  { group: 'follow-up', expect: 'single', last: 'claude', prompt: 'Make it shorter' },
  { group: 'follow-up', expect: 'single', last: 'grok', prompt: 'もっと短くして' },
  { group: 'follow-up', expect: 'single', last: 'claude', prompt: 'What would the council charge for that?' },
  { group: 'follow-up', expect: 'council', last: 'grok', prompt: 'Now debate it' },
  { group: 'follow-up', expect: 'council', last: 'claude', prompt: 'Ask the others what they think' },
  { group: 'follow-up', expect: 'council', last: 'grok', prompt: 'Everyone weigh in on this' },
  { group: 'follow-up', expect: 'collaborate', last: 'claude', prompt: 'Have the team take it from here' },
  { group: 'follow-up', expect: 'parallel', last: 'grok', prompt: 'Get an answer from all three of you' },
  { group: 'follow-up', expect: 'collaborate', last: 'grok', prompt: 'Design and implement a production-ready auth service' },
  { group: 'follow-up', expect: 'ask', last: 'grok', prompt: 'これについて全員で議論してください' },

  // Requests addressed to the agents as a group
  { group: 'team-request', expect: 'council', prompt: 'As a council, decide whether we should move from Postgres to DynamoDB.' },
  { group: 'team-request', expect: 'council', prompt: 'Debate this: should a two-person startup use Kubernetes?' },
  { group: 'team-request', expect: 'council', prompt: "I'd like a council debate on whether to raise prices by 20%." },
  { group: 'team-request', expect: 'council', prompt: "Get everyone's view on whether I should rewrite our billing job in Go." },
  { group: 'team-request', expect: 'collaborate', prompt: 'Please work together on this architecture and list the tradeoffs' },
  { group: 'team-request', expect: 'collaborate', prompt: 'Work together on a migration plan from a single server to two regions.' },
  { group: 'team-request', expect: 'collaborate', prompt: 'Team up and write a product spec for a plant watering reminder app.' },
  { group: 'team-request', expect: 'team', prompt: 'Put your heads together and find the weakest assumption in this business plan: free coffee, paid seats.' },
  { group: 'team-request', expect: 'team', prompt: 'All of you: review this launch plan and tell me what breaks first.' },
  { group: 'team-request', expect: 'team', prompt: 'I want all of you to come up with names for a running app.' },
  { group: 'team-request', expect: 'parallel', prompt: 'Can each of you answer separately: what is the biggest risk in opening a second shop?' },
  { group: 'team-request', expect: 'parallel', prompt: "Show me your answers side by side: what's the best way to learn piano at 40?" },
  { group: 'team-request', expect: 'relay', prompt: 'Draft then critique a one-page incident review template.' },
  {
    group: 'team-request',
    expect: 'collaborate',
    prompt: lines(
      'Work as a team to fix this:',
      '',
      '```ts',
      'export function parse(input: string) {',
      '  return JSON.parse(input) as Config;',
      '}',
      '```',
    ),
  },

  // Large tasks with no request for a team in them
  {
    group: 'large-task',
    expect: 'collaborate',
    prompt: lines(
      'Build a habit tracker with:',
      '1. a Postgres schema',
      '2. a REST API with auth',
      '3. a React front end',
      '4. tests and a deployment script',
    ),
  },
  {
    group: 'large-task',
    expect: 'collaborate',
    prompt: 'Design and implement a multi-tenant notification service with a queue, a retry policy, an admin API, and a dashboard.',
  },
  {
    group: 'large-task',
    expect: 'ask',
    prompt: 'Plan our product launch: positioning, pricing, landing page copy, a six-week email sequence, and a budget.',
  },
  {
    group: 'large-task',
    expect: 'ask',
    prompt:
      'We are moving a family bakery from one shop to three over the next eighteen months and I need the whole thing thought ' +
      'through properly. Cover how to choose the two new sites given that we deliver to offices before eight in the morning, ' +
      'what to centralise in one kitchen and what has to stay in each shop, how many people we need to hire and in what order, ' +
      'how to phase the spending so we never drop below two months of costs in the bank, what we would need to change in the ' +
      'ordering system, and how to tell regular customers without making it sound like we are turning into a chain. Finish with ' +
      'a month-by-month schedule and the three decisions that would be hardest to reverse.',
  },

  // The team is mentioned, but declined
  { group: 'declined-team', expect: 'single', prompt: 'No need to debate this, just tell me which is cheaper for two people: train or bus?' },
  { group: 'declined-team', expect: 'single', prompt: "Don't work together on this one. What year did the Berlin Wall fall?" },
  { group: 'declined-team', expect: 'single', prompt: 'Quick answer: what does a town council actually do?' },
];
