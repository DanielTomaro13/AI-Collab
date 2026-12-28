import type { LabelledPrompt } from './router-auto-prompts.js';

/**
 * Labelled before the group wordings were widened and kept out of the tuning loop. The first score was 46 of 55 with
 * no unwanted team: nine requests for the group got one model, eight of them as a question for the classifier. Six of
 * the nine have been fixed since. "Team effort please", "all of your heads", and "please debate, ..." are known misses.
 */
export const AUTO_PROMPTS_SECOND_CHECK: LabelledPrompt[] = [
  // Asks for the group
  { group: 'team-request', expect: 'team', prompt: 'Get the AIs to argue about whether I should lease or buy the van' },
  { group: 'team-request', expect: 'team', prompt: 'can all the models look at this and tell me who is right: my dentist or my mum' },
  { group: 'team-request', expect: 'team', prompt: 'I want to hear from all three of you, is a cargo bike worth it with two kids' },
  { group: 'team-request', expect: 'team', prompt: 'Have the agents write a one page plan for a street party' },
  { group: 'team-request', expect: 'team', prompt: 'team effort please: a revision timetable for four A levels' },
  { group: 'team-request', expect: 'team', prompt: 'Decide this as a council: keep the dog breeder deposit or rescue instead?' },
  { group: 'team-request', expect: 'team', prompt: 'let the agents discuss it and come back with one answer. loft conversion or side extension?' },
  { group: 'team-request', expect: 'team', prompt: 'Use all of your heads for this one: name a bakery that sells only pies' },
  { group: 'team-request', expect: 'team', prompt: 'Could the three of you compare notes on this and agree a budget for a kitchen refit, 14k max' },
  { group: 'team-request', expect: 'team', prompt: 'all agents: find the holes in my argument that rent caps work' },
  { group: 'team-request', expect: 'team', prompt: "Give me every model's answer to this: how many piano tuners are in Chicago?" },
  { group: 'team-request', expect: 'team', prompt: 'please debate, is it rude to leave a wedding before the cake' },
  { group: 'team-request', expect: 'team', prompt: 'Collaborate as a team on a grant application for our allotment' },
  { group: 'team-request', expect: 'team', prompt: 'I need a council decision on this: sell my shares now or wait a year' },
  { group: 'team-request', expect: 'team', prompt: 'Work as a group on this: a lesson plan about volcanoes for year 4' },
  { group: 'follow-up', expect: 'team', last: 'claude', prompt: 'what would the other models say' },
  { group: 'follow-up', expect: 'team', last: 'grok', prompt: 'get another opinion from the rest of the team' },
  { group: 'follow-up', expect: 'team', last: 'claude', prompt: 'do all of you agree' },
  { group: 'follow-up', expect: 'team', last: 'grok', prompt: 'let the others have a look' },
  { group: 'follow-up', expect: 'team', last: 'claude', prompt: 'have the other two check your maths' },
  { group: 'follow-up', expect: 'team', last: 'antigravity', prompt: 'ok now do it as a team' },
  { group: 'follow-up', expect: 'team', last: 'claude', prompt: 'can you all vote on it' },

  // Uses the same words for something else
  { group: 'everyday', expect: 'single', prompt: 'can everyone in my family use the same railcard' },
  { group: 'everyday', expect: 'single', prompt: 'Would everyone at a 5 year old party eat vegan cake?' },
  { group: 'everyday', expect: 'single', prompt: 'the council wants everyone to use the new bins, what goes in the blue one' },
  { group: 'everyday', expect: 'single', prompt: 'as a team manager in retail what should I earn' },
  { group: 'everyday', expect: 'single', prompt: 'Which models of Dyson work with the old wall dock?' },
  { group: 'everyday', expect: 'single', prompt: 'do letting agents work together to push rents up?' },
  { group: 'everyday', expect: 'single', prompt: 'have the agents at my estate agency got a legal duty to pass on my offer' },
  { group: 'everyday', expect: 'single', prompt: 'my sister and her husband debate everything at dinner, how do i cope' },
  { group: 'everyday', expect: 'single', prompt: 'ask me quiz questions as a team captain would' },
  { group: 'everyday', expect: 'single', prompt: 'How long is a UK council tax rebate meant to take' },
  { group: 'everyday', expect: 'single', prompt: 'is it normal for a doctor to be annoyed about a second opinion' },
  { group: 'everyday', expect: 'single', prompt: 'Good warm up games to do as a team before five a side' },
  { group: 'code', expect: 'single', prompt: 'All my Django models need a tenant_id, what is the cleanest way to add it?' },
  { group: 'code', expect: 'single', prompt: 'make the models load lazily in this Three.js scene' },
  { group: 'code', expect: 'single', prompt: 'Can both services share one Redis instance or should each have its own?' },
  { group: 'code', expect: 'single', prompt: 'Compare all models with AIC in R and pick the best' },
  { group: 'code', expect: 'single', prompt: 'design and build a tiny CLI that renames photos by date' },
  { group: 'code', expect: 'single', prompt: 'create a config for my api gateway with auth, caching, logging and rate limits' },
  { group: 'code', expect: 'single', prompt: 'Build a regex that matches UK postcodes and add tests' },
  { group: 'writing', expect: 'single', prompt: 'write a text asking everyone to split the bill for the cottage' },
  {
    group: 'writing',
    expect: 'single',
    prompt: 'does this read as rude?\n\nCan all of you please stop leaving mugs in the sink. Everyone needs to help.',
  },
  {
    group: 'writing',
    expect: 'single',
    prompt: 'Answer this email politely, I cannot make it\n\nHi both, could everyone weigh in on the venue by tonight? Work together if you can.',
  },
  {
    group: 'writing',
    expect: 'single',
    prompt: 'what mark would this get\n\nAs a team we built a weather balloon. Everyone helped and we debated the launch site.',
  },
  { group: 'writing', expect: 'single', prompt: 'Write a birthday message from all of us at work to a colleague turning 50' },
  { group: 'translation', expect: 'single', prompt: 'how do you say "ask the others" in Polish' },
  { group: 'translation', expect: 'single', prompt: 'in welsh please\n\nEveryone, discuss the plan with each other.' },
  { group: 'follow-up', expect: 'single', last: 'claude', prompt: 'change everyone to everybody' },
  { group: 'follow-up', expect: 'single', last: 'grok', prompt: 'which of the models is cheapest to run' },
  { group: 'follow-up', expect: 'single', last: 'claude', prompt: 'what if the team disagrees with me' },
  { group: 'follow-up', expect: 'single', last: 'claude', prompt: 'can everyone read it without an account?' },
  { group: 'follow-up', expect: 'single', last: 'grok', prompt: 'and if I go as a group?' },
  { group: 'follow-up', expect: 'single', last: 'claude', prompt: 'give me the other three' },
  { group: 'follow-up', expect: 'single', last: 'grok', prompt: 'let me think together with my wife first, summarise it for her' },
];
