import type { LabelledPrompt } from './router-auto-prompts.js';

const lines = (...parts: string[]): string => parts.join('\n');

/**
 * Labelled before the Auto heuristics were changed and kept out of the tuning loop. The first score was
 * 44 of 45; the miss, a question mark in a Cyrillic prompt read as a plain question, was then fixed.
 */
export const AUTO_PROMPTS_HELD_OUT: LabelledPrompt[] = [
  { group: 'everyday', expect: 'single', prompt: 'who sits on a parish council and are they paid' },
  { group: 'everyday', expect: 'single', prompt: 'What did they argue about in the Lincoln-Douglas debates?' },
  { group: 'everyday', expect: 'single', prompt: 'compare costco and sams club membership for a family of 5' },
  {
    group: 'everyday',
    expect: 'single',
    prompt: lines('I have these in the fridge, what can I cook?', '* half a cabbage', '* eggs', '* kimchi', '* leftover rice'),
  },
  {
    group: 'everyday',
    expect: 'single',
    prompt:
      'My landlord says I owe for a new carpet because of a stain near the balcony door. The carpet was already worn when we ' +
      'moved in four years ago and I have dated photos of the whole flat from the first day, including that corner. He sent a ' +
      'quote for the entire living room, not only the damaged part, and he wants to take it out of the deposit. The contract ' +
      'mentions fair wear and tear but does not define it, and there is a line about professional cleaning at the end of the ' +
      'tenancy, which we did pay for and have a receipt for. He has now stopped answering messages and the deposit scheme says ' +
      'I have fourteen days to respond. What are my chances and what should I send them first?',
  },
  { group: 'everyday', expect: 'single', prompt: 'How do bees work together to build a hive?' },
  { group: 'everyday', expect: 'single', prompt: 'Is a team of 5 too big for a school science project?' },

  {
    group: 'writing',
    expect: 'single',
    prompt: lines(
      'Can you clean up the grammar in this post?',
      '',
      '• Deploy moved to Thursday',
      '• QA need the build by noon',
      "• Let's all collaborate on the release notes",
    ),
  },
  { group: 'writing', expect: 'single', prompt: 'Write a LinkedIn post about what I learned leading a design and implementation project.' },
  {
    group: 'writing',
    expect: 'single',
    prompt:
      'shorten this to under 40 words: We asked for a second opinion from an independent surveyor, who agreed that the roof ' +
      'needs replacing within two years but thought the quote we had been given was high, so we are now collecting three more ' +
      'quotes and hope to decide by the end of March.',
  },
  { group: 'writing', expect: 'single', prompt: 'Give me five titles for an essay on the architecture of Barcelona.' },
  { group: 'writing', expect: 'single', prompt: "Help me prepare for a debate about nuclear energy; I'm arguing in favor." },

  {
    group: 'code',
    expect: 'single',
    prompt: lines(
      "what's wrong with this sql",
      '',
      'SELECT c.name, SUM(o.total) AS spend',
      'FROM customers c',
      'LEFT JOIN orders o ON o.customer_id = c.id',
      "WHERE o.created_at > '2026-01-01'",
      'GROUP BY c.id',
      'HAVING spend > 100',
      'ORDER BY spend DESC;',
    ),
  },
  {
    group: 'code',
    expect: 'single',
    prompt: lines(
      '```yaml',
      'on:',
      '  push:',
      '    branches: [main]',
      'jobs:',
      '  deploy:',
      "    if: github.event_name == 'pull_request'",
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: actions/checkout@v4',
      '      - run: npm ci',
      '      - run: npm run deploy',
      '```',
      'Why is this job always skipped?',
    ),
  },
  { group: 'code', expect: 'single', prompt: 'Give me a bash one-liner that deletes node_modules folders older than 30 days' },
  { group: 'code', expect: 'single', prompt: 'Is a microservice architecture overkill for 3 developers?' },
  {
    group: 'code',
    expect: 'single',
    prompt: lines(
      'Add input validation to this endpoint:',
      '',
      "app.post('/bookings', async (c) => {",
      '  const body = await c.req.json();',
      '  const court = await db.courts.find(body.courtId);',
      '  if (!court) {',
      "    return c.json({ error: 'not found' }, 404);",
      '  }',
      '  const start = new Date(body.start);',
      '  const end = new Date(body.end);',
      '  const clash = await db.bookings.findOverlap(court.id, start, end);',
      '  if (clash) {',
      "    return c.json({ error: 'already booked' }, 409);",
      '  }',
      '  const booking = await db.bookings.insert({',
      '    courtId: court.id,',
      '    memberId: body.memberId,',
      '    start,',
      '    end,',
      '    notes: body.notes,',
      '  });',
      '  await mailer.send(body.memberId, booking);',
      '  return c.json({ booking }, 201);',
      '});',
    ),
  },
  {
    group: 'code',
    expect: 'single',
    prompt: lines(
      'Convert this to a functional component',
      '',
      'class Timer extends React.Component {',
      '  /*',
      '   * - starts on mount',
      '   * - stops on unmount',
      '   */',
      '  state = { seconds: 0 };',
      '  componentDidMount() {',
      '    this.id = setInterval(() => this.setState((s) => ({ seconds: s.seconds + 1 })), 1000);',
      '  }',
      '  componentWillUnmount() {',
      '    clearInterval(this.id);',
      '  }',
      '  render() {',
      '    return <p>{this.state.seconds}</p>;',
      '  }',
      '}',
    ),
  },

  {
    group: 'logs',
    expect: 'single',
    prompt: lines(
      'Exception in thread "main" java.lang.IllegalStateException: Pool is closed',
      '\tat com.example.pool.Pool.borrow(Pool.java:118)',
      '\tat com.example.jobs.Importer.lambda$run$2(Importer.java:64)',
      '\tat java.base/java.util.ArrayList.forEach(ArrayList.java:1596)',
      '\tat com.example.jobs.Importer.run(Importer.java:61)',
      '\tat com.example.Main.main(Main.java:22)',
      'Caused by: java.io.IOException: Broken pipe',
      '\tat java.base/sun.nio.ch.FileDispatcherImpl.write0(Native Method)',
      '\tat java.base/sun.nio.ch.SocketDispatcher.write(SocketDispatcher.java:62)',
      '\tat java.base/sun.nio.ch.IOUtil.writeFromNativeBuffer(IOUtil.java:137)',
      '\t... 5 more',
      '',
      'any idea?',
    ),
  },
  {
    group: 'logs',
    expect: 'single',
    prompt: lines(
      'pods stuck like this for an hour, whats going on',
      'NAME                     READY   STATUS             RESTARTS   AGE',
      'web-7c9d5b6f4b-2xk9p     0/1     ImagePullBackOff   0          62m',
      'web-7c9d5b6f4b-8hq4z     0/1     ImagePullBackOff   0          62m',
      'worker-5f6c8d7b9-qk2lm   1/1     Running            3          4d1h',
    ),
  },
  {
    group: 'logs',
    expect: 'single',
    prompt: lines(
      '192.0.2.14 - - [02/Mar/2026:04:11:09 +0000] "GET /wp-login.php HTTP/1.1" 404 153 "-" "curl/8.5.0"',
      '192.0.2.14 - - [02/Mar/2026:04:11:10 +0000] "GET /admin HTTP/1.1" 404 153 "-" "curl/8.5.0"',
      '192.0.2.14 - - [02/Mar/2026:04:11:10 +0000] "GET /backup.zip HTTP/1.1" 404 153 "-" "curl/8.5.0"',
      '192.0.2.14 - - [02/Mar/2026:04:11:11 +0000] "GET /old HTTP/1.1" 404 153 "-" "curl/8.5.0"',
      '192.0.2.14 - - [02/Mar/2026:04:11:12 +0000] "GET /test HTTP/1.1" 404 153 "-" "curl/8.5.0"',
      '192.0.2.14 - - [02/Mar/2026:04:11:12 +0000] "GET /dev HTTP/1.1" 404 153 "-" "curl/8.5.0"',
      '',
      'Is this someone scanning my server, and should I worry about it?',
    ),
  },

  { group: 'translation', expect: 'single', prompt: "What does 'travaillons ensemble' mean in English?" },
  { group: 'translation', expect: 'single', prompt: 'Translate to Italian: All of you are invited to the party on Saturday.' },

  { group: 'non-english', expect: 'single', prompt: 'Wie lange muss ich Kartoffeln kochen?' },
  { group: 'non-english', expect: 'ask', prompt: '请帮我把这句话翻译成英文:今天下午的会议改到三点。' },
  { group: 'non-english', expect: 'ask', prompt: 'Как лучше подготовиться к собеседованию на должность аналитика?' },
  { group: 'non-english', expect: 'ask', prompt: 'みんなで協力して、予約システムの設計案をまとめてください。' },
  { group: 'non-english', expect: 'ask', prompt: 'बारिश के बारे में एक छोटी कविता लिखो' },
  { group: 'non-english', expect: 'ask', prompt: '세 모델 모두의 의견을 듣고 싶어요. 월세와 전세 중 무엇이 나을까요?' },

  { group: 'follow-up', expect: 'single', last: 'claude', prompt: 'ok but cheaper' },
  { group: 'follow-up', expect: 'single', last: 'grok', prompt: 'and what about for two people?' },
  { group: 'follow-up', expect: 'single', last: 'claude', prompt: 'does the council have to approve it?' },
  { group: 'follow-up', expect: 'council', last: 'claude', prompt: 'what do the rest of you think?' },
  { group: 'follow-up', expect: 'team', last: 'grok', prompt: 'run that past the whole team' },
  { group: 'follow-up', expect: 'team', last: 'antigravity', prompt: 'let all three of you have a go at it' },

  {
    group: 'team-request',
    expect: 'council',
    prompt: 'I need you to debate whether we should sunset the free tier, then give me one recommendation.',
  },
  { group: 'team-request', expect: 'council', prompt: 'Convene a council on this: hire a contractor or a full-time engineer?' },
  { group: 'team-request', expect: 'council', prompt: 'Put this to a debate: remote-first or hybrid for a 12-person company' },
  { group: 'team-request', expect: 'collaborate', prompt: 'Could you all collaborate on a grant proposal for a community garden?' },
  {
    group: 'team-request',
    expect: 'collaborate',
    prompt: 'Split this up between you: research competitors, draft pricing, and write the landing page.',
  },
  { group: 'team-request', expect: 'team', prompt: "I'd like to hear from each model on this: is it worth learning Rust in my forties?" },

  {
    group: 'large-task',
    expect: 'collaborate',
    prompt: 'Build me a small SaaS for booking tennis courts: database schema, backend API, web UI, payments, and automated tests.',
  },
  {
    group: 'large-task',
    expect: 'collaborate',
    prompt:
      'Architect and build an event-driven order processing platform with idempotent consumers, an audit log, monitoring and a rollout plan.',
  },
  {
    group: 'large-task',
    expect: 'ask',
    prompt:
      'I am organising a two-day regional gardening conference for around three hundred people next June and I am starting from ' +
      'nothing. I need a plan that covers finding and negotiating with a venue, a programme with parallel sessions for beginners ' +
      'and professionals, how to approach sponsors and what to offer them at each level, ticket pricing with an early discount, ' +
      'a volunteer rota for both days, what to do if it rains during the outdoor demonstrations, and how to promote it on a small ' +
      'budget. Set out who should own each part, what has to happen first, what can run at the same time, and give me a realistic ' +
      'budget with the main assumptions written down so that my committee can challenge them.',
  },

  { group: 'declined-team', expect: 'single', prompt: "Skip the council, one model is fine. What's the boiling point of ethanol?" },
];

/**
 * Written after the first version of the heuristics was finished. The first score was 27 of 30; "Everyone, what do you
 * think", "each of your opinions", and "you lot" were missed then and have been fixed since.
 */
export const AUTO_PROMPTS_FINAL_CHECK: LabelledPrompt[] = [
  { group: 'everyday', expect: 'single', prompt: 'how do i get quotes from multiple agents without being spammed' },
  { group: 'everyday', expect: 'single', prompt: 'I want a job at the council, how do i stand out' },
  { group: 'everyday', expect: 'single', prompt: 'Can I get a refund from all of the shops that closed?' },
  { group: 'everyday', expect: 'single', prompt: 'Which is the best architecture podcast?' },
  { group: 'everyday', expect: 'single', prompt: 'should i debate this with my father in law or let it go' },
  {
    group: 'everyday',
    expect: 'single',
    prompt: 'my flatmates and i need to split this up fairly: rent 1800, one ensuite, two small rooms',
  },
  { group: 'everyday', expect: 'single', prompt: 'Design a 3 day gym split' },
  { group: 'everyday', expect: 'single', prompt: 'is 6 agents enough for a small call centre' },
  { group: 'everyday', expect: 'single', prompt: 'have you ever read dune' },
  { group: 'writing', expect: 'single', prompt: 'write a haiku about teamwork' },
  {
    group: 'writing',
    expect: 'single',
    prompt: lines(
      'Can you review this and tell me if the trade-offs section is clear?',
      '',
      'We chose Postgres over DynamoDB because our access patterns change weekly.',
      '',
      'We will revisit in a year.',
    ),
  },
  {
    group: 'writing',
    expect: 'single',
    prompt: lines(
      'Rate this pitch out of 10:',
      '',
      'All of you waste hours booking courts. We fix that. Everyone, take a seat and try the demo.',
    ),
  },
  { group: 'code', expect: 'single', prompt: 'Work together with my existing nginx config: add gzip and http2' },
  { group: 'code', expect: 'single', prompt: 'create a kanban app in a single html file' },
  { group: 'code', expect: 'single', prompt: 'set up eslint and prettier in my repo with tests and ci' },
  {
    group: 'logs',
    expect: 'single',
    prompt: lines(
      '10:42:01 GET /health 200',
      '10:42:05 GET /health 200',
      '10:42:09 GET /health 503',
      '10:42:13 GET /health 503',
      '',
      'when did it go down',
    ),
  },
  {
    group: 'translation',
    expect: 'single',
    prompt: 'What do all of you guys at the company do on fridays? translate to dutch',
  },
  { group: 'follow-up', expect: 'single', last: 'claude', prompt: 'what would the team name be then' },
  { group: 'follow-up', expect: 'single', last: 'claude', prompt: 'ok do that' },
  { group: 'follow-up', expect: 'single', last: 'claude', prompt: 'get rid of the intro' },
  { group: 'follow-up', expect: 'single', last: 'claude', prompt: 'use the first one' },
  { group: 'follow-up', expect: 'single', last: 'claude', prompt: 'let me see the full version' },
  { group: 'follow-up', expect: 'single', last: 'grok', prompt: 'can i see the shorter one again' },
  { group: 'follow-up', expect: 'council', last: 'grok', prompt: 'debate it' },
  { group: 'follow-up', expect: 'team', last: 'claude', prompt: 'pass this to the whole team' },
  { group: 'team-request', expect: 'council', prompt: 'Everyone, what do you think about moving to a 4 day week?' },
  { group: 'team-request', expect: 'council', prompt: 'I want each of your opinions on this: sell or rent out the flat?' },
  {
    group: 'team-request',
    expect: 'collaborate',
    prompt: 'you lot work together and plan my wedding, budget 9k, 60 guests',
  },
  { group: 'team-request', expect: 'council', prompt: 'Hold a council on whether I should drop out of my PhD' },
  { group: 'team-request', expect: 'collaborate', prompt: 'Collaborate on a 12 month content strategy for a pottery studio.' },
];
