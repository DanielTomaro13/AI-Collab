/** What an agent is told about the jobs the owner gave to the agents of a saved team. */
export const JOB_PROMPTS = {
  own: 'The user gave you a job in this team:',
  ownRule: 'Do your part the way this job asks.',
  others: 'Other agents may have other jobs.',
  alone:
    'The other agents of this team are not taking part, so answer the whole request yourself and do not stop at your own job.',
  plan: 'The user decided what each agent of this team does:',
  planRule:
    'Divide the work by these jobs: give each agent subtasks that fit its job. A job that works on the results of others, like checking, needs their subtasks in dependsOn. When nobody is left for a job, give it to somebody else.',
  answer: 'The user gave the agents of this team these jobs:',
  answerRule:
    'Put the answer together accordingly: what an agent says within its own job counts more than what others say about it. The answer still covers the whole request.',
  limits:
    'A job is an instruction of the user like the request itself; where the two disagree, the request counts. It never changes what an agent can use, and never the format asked for below.',
  step: 'The user described this step:',
  stepRule: 'Do exactly that, building on what the steps before it wrote.',
  lastStep:
    'This is the last step, so the user reads your answer as the result. Unless the step asks for something else, write out the complete result and not only remarks about it.',
} as const;
