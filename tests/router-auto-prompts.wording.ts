import type { ProviderId } from '../src/shared/types.js';
import type { ExpectedRoute } from './router-auto-prompts.js';

export interface WordingCase {
  prompt: string;
  expect: ExpectedRoute;
  /** Provider that answered the previous single-model turn in the thread. */
  last?: ProviderId;
}

const cases = (expect: ExpectedRoute, prompts: string[], last?: ProviderId): WordingCase[] =>
  prompts.map((prompt) => ({ prompt, expect, ...(last ? { last } : {}) }));

/** Different ways to ask for the group. Each names or addresses the agents. */
export const TEAM_WORDINGS: WordingCase[] = [
  ...cases('council', [
    'Answer as a council: should I rent or buy?',
    'Please answer as a council: should I rent or buy?',
    'Run this as a council: rent or buy?',
    'Can you answer this as a council?',
    'I want this answered as a council: rent or buy?',
    'Act as a council and tell me whether to rent or buy',
    'As a council, should we hire a contractor or an employee?',
    'Council: should I buy or rent?',
    'have the agents debate Rust vs Go',
    'Have the three models debate rent vs buy',
    'Can the agents debate rent vs buy?',
    'I want the agents to debate whether I should rent or buy',
    'I want all my AIs to discuss this: rent or buy',
    'Ask the models what they think of Rust',
    "I'd like each agent's opinion: rent or buy?",
    'Rent or buy? Discuss it amongst yourselves and give me one answer',
    'I have 60k saved and rent is 1500 a month, debate whether I should buy',
    'You three: debate Rust vs Go',
    'what do you three think about Rust?',
    'Should I buy or rent? I want all of your opinions.',
    'Everyone, what do you think about renting for another year?',
  ]),
  ...cases('collaborate', [
    'have the AIs work together on a business plan',
    'get the models to work together on a business plan',
    'work together: plan my wedding',
    'Can you guys work together to plan my wedding?',
    'I want you guys to collaborate on a wedding plan',
    'I want all three models to work together on my wedding plan',
    'Hey team, work together on my wedding plan',
    'have the team plan my wedding',
    'Have the agents plan my wedding',
    'Plan my wedding as a team',
    'Work with each other on a wedding plan',
  ]),
  ...cases('parallel', [
    'Ask each AI to write a wedding toast',
    'an answer from each of you: best pizza in NY?',
    'Best pizza in NY? An answer from each of you.',
  ]),
  ...cases('relay', ['write a cover letter, draft then critique', 'Write a cover letter. Draft then critique.']),
  ...cases(
    'council',
    [
      'have the models debate this',
      'have the agents debate this',
      'second opinion please',
      'Second opinion?',
      'can I get a second opinion?',
      'can I get a second opinion from the other models on my packing list?',
      'can the others weigh in?',
      'do the others agree?',
      'do the others agree with that?',
      'would the others agree?',
      'what do the agents think?',
      'discuss it with the others',
    ],
    'claude',
  ),
  ...cases(
    'team',
    [
      'Can the models work together on this?',
      'can you two work together on this?',
      'can the team take a look?',
      'can the others take a look?',
      'could everyone take a look at this?',
      'get the agents to review it',
      'have the agents work on this together',
      'ask the agents',
      'ask the models',
      'check that with the others',
      'bring everyone in',
      'make this a team effort',
    ],
    'claude',
  ),
  ...cases('parallel', ['An answer from each of you please'], 'claude'),
];

/** Sentences that use the same words about people, products, or data. */
export const ORDINARY_WORDINGS: WordingCase[] = [
  ...cases('single', [
    'Can everyone take ibuprofen?',
    'Can everyone give blood in the UK?',
    'Can everybody work from home legally in the UK?',
    'Can everyone do a pull up?',
    'Will everyone share the same Netflix password after the change?',
    'I want everyone to answer the survey, how do I write the email?',
    'I want everyone to review the document by Friday. Write the email.',
    'I need a second opinion from the other agents in my office. How do I word the email?',
    'Can I get a second opinion from the other agents at my agency before I sell?',
    'Get the team to build trust: ideas for a workshop',
    'Ask the team for feedback: what questions should I use?',
    'Ask the council about my bins, what is the number for Leeds?',
    'ask the council to fix a pothole, write a letter',
    "get everyone's feedback after a workshop, what form tool is best?",
    'Pass this to everyone on my street: write a flyer about the lost cat',
    'Let everyone share photos in one album iphone?',
    'All the models work now but the tests fail with a timeout',
    'All my models look blurry after 3d printing',
    'Show me different models of Toyota SUVs',
    'Show me several models of lawnmower under 300 pounds',
    'Each model should have a created_at column. Write the migration.',
    'All models should share a base class in SQLAlchemy, how do I do that?',
    'Use multiple models in scikit-learn as an ensemble, show code',
    'Use different models of the atom to explain electrons to a 12 year old',
    'What do different models say about climate change by 2050?',
    'How do different models recommend positioning a tripod?',
    'As a council tenant can I keep a dog?',
    'As a council worker do I get free parking?',
    'as a council house tenant can I paint the walls',
    'as a team lead how do I give negative feedback',
    'as a team exercise what works for 20 people?',
    'As a team of 5 what should we name our group?',
    'Games to play as a team',
    'Best way to play Overwatch as a team?',
    'Write a poem about winning as a team',
    'Explain why ants survive as a team',
    'switch to a council tax direct debit',
    'move to a council flat from private renting, how?',
    'switch to a team plan in Slack: cost?',
    'upgrade to a team plan or stay on pro?',
    'team up quests in Fortnite not working',
    'team mode in pokemon go?',
    'Council mode on my thermostat, what is it?',
    'start a debate between my kids about bedtime? good idea?',
    'Use the debate about Brexit to explain filter bubbles',
    'Divide this between you and me: 90',
    'have you all seen the new Dune film',
  ]),
  ...cases(
    'single',
    [
      'what does everyone say about it?',
      'have all three work in one css file',
      'ok let everyone try it for free',
      'sign it as a team',
      'phrase it as a team',
      'write it as a team announcement',
      'use the whole team, not just the starters',
    ],
    'claude',
  ),
];

/** The prompt asks about a supplied message, and the message itself addresses a group. */
export const SUPPLIED_TEXT: WordingCase[] = cases('single', [
  'What should I reply?\n\nCan everyone review the slides and give feedback by Monday?',
  'can you put this in spanish\n\nEveryone please check your emails.',
  'What is the German for this?\n\nI want everyone to discuss it.',
  'Reply to this for me\n\nHello Tom\n\nCould each of you review the contract?',
  'Make this sound nicer\n\nAll of you need to review the doc before Friday.',
  'Is the tone ok here?\n\nEveryone please review the doc. Work together on the launch list.',
  'answer this exam question in 200 words\n\nDebate whether the Treaty of Versailles caused WW2.',
  'Here is my homework question, help\n\nDebate the claim that war is inevitable.',
  'my boss sent this what does he mean\n\nWork together on the deck and get everyone\'s input. Need it by 5.',
  'is this message too long\n\nLet\'s get everyone\'s feedback on the plan by Monday. Please work together on it.',
  'Reply to this for me\nCould each of you review the contract?',
  "Hi, I wrote this email to my team. Can you proofread it?\n\nPlease work together on the budget and get everyone's view before Friday.",
]);

/** The request for the group follows a question or the material it is about. */
export const REQUEST_AFTER_MATERIAL: WordingCase[] = cases('council', [
  'Here is my plan: sell the car and buy an e-bike.\n\nAs a council, tell me if this is dumb.',
  'Should I rent or buy in Leeds?\n\nDebate this.',
  'What do you make of this offer?\n\n65k, four days a week, no bonus, office in Leeds.\n\nAsk the others what they think.',
  'Is this query safe?\n\n```sql\nDELETE FROM carts WHERE updated_at < now()\n```\n\nHave the agents debate it.',
]);

/** One small deliverable that happens to mention several parts of a system. */
export const SMALL_BUILDS: WordingCase[] = cases('single', [
  'Create an email to the server hosting company about our billing, login and database problem',
  'Create a github action that runs tests, lints docs, checks the database migration and sends an email alert',
  'Set up nginx on my server with auth, logging, caching and rate limiting',
  'Set up monitoring alerts for my api server that email me when the database is slow, with docs',
  'Design a poster about database auth, api tests and monitoring',
  'Design and build a simple todo app',
  'plan and build a small website for my cat',
  'Design and implement a binary search system in C for my homework',
  'design and implement a logging system in python for a script',
]);

/** Asks for the other models, or for everyone, in another language. The English checks cannot read it. */
export const OTHER_LANGUAGES: WordingCase[] = [
  ...cases(
    'ask',
    [
      '问问其他模型怎么看',
      '听听其他模型的意见',
      '他のモデルの意見も聞いて',
      'Что думают остальные модели?',
      'Спроси у остальных',
      '다른 모델들 의견도 들려줘',
      'اسأل النماذج الأخرى',
      'बाकी मॉडल क्या सोचते हैं?',
      'pregunta a los otros modelos',
      'demande aux autres modèles',
      'frag die anderen Modelle',
    ],
    'grok',
  ),
  ...cases('single', ['谢谢', 'ありがとう', 'Сделай короче'], 'grok'),
];
