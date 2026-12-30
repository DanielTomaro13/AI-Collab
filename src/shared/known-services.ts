export interface KnownService {
  key: string;
  name: string;
  slug: string;
  url: string;
  /** Names that also belong to this service, with everything below them. */
  hosts: string[];
  about: string;
  how: 'sign_in' | 'none' | 'key';
  keyHelp?: { link: string; steps: string[]; header: string; prefix?: string };
  /** How far we have seen it work: up to its login page, with an answer to a question, or not at all. */
  seen: 'login_page' | 'answers' | 'no';
  /** Who signs people in for it. Without this it has to be one of the service's own hosts. */
  issuer?: string;
  /** Hosts beside the issuer's that are part of the same sign-in. */
  alsoSignsInAt?: string[];
}

export const KNOWN_SERVICES: KnownService[] = [];
export const NOT_POSSIBLE: { name: string; why: string }[] = [];
