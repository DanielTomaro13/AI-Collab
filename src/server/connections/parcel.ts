import type { LibraryItem } from '../../shared/library.js';
import type { Library } from '../library/types.js';

/** What somebody else made for agents, taken apart: a plugin, or a folder with skills. */
export interface Parcel {
  name: string;
  version?: string;
  source: { link: string; commit?: string };
  skills: { item: LibraryItem; leftOut: string[] }[];
  roles: LibraryItem[];
  /** They are connected like any other, on the page on the Mac. */
  services: { name: string; url: string }[];
  programs: { name: string; package?: string }[];
  leftOut: { what: string; why: string }[];
}

/** Only reads. Nothing of it is run, and no instruction in it is followed. */
export async function readParcel(_source: { folder: string } | { link: string }): Promise<Parcel> {
  throw new Error('Nothing can be taken over yet.');
}

/** Puts what the owner chose into the library. Ids, as they stand in the parcel. */
export function takeParcel(_parcel: Parcel, _chosen: { skills: string[]; roles: string[] }, _library: Library): void {
  throw new Error('Nothing can be taken over yet.');
}
