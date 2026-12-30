// #338: every query word matches as a word prefix, in any order and across punctuation; decomposed letters fold like
// composed ones; underscores and several Artists in the grid's address.
import { describe, expect, test } from "bun:test";
import { foldQuery, foldText, highlightHtml } from "../src/shared/fold";
import { scoreFolded, textMatches } from "../src/shared/score";
import { filterChips, parseQuery } from "../src/shared/filters";
import { defaultLibraryState, filterVideos, hasArtistNamed, libraryQuery, parseLibrarySearch } from "../src/shared/libraryView";
import type { VideoDto } from "../src/shared/types";

const score = (text: string, q: string) => scoreFolded(foldText(text), foldQuery(q));
const artist = (name: string) => ({ id: name, name, nameLatin: null, local: true, proposed: false, suggested: false });
const video = (id: string, ...names: string[]) => ({ id, type: "song", available: true, favoritedAt: null, artists: names.map(artist) }) as unknown as VideoDto;

describe("words", () => {
  test("punctuation and word order do not matter; every word must match as a prefix", () => {
    expect(score("Huun-Huur-Tu", "huun huur tu")).not.toBeNull();
    expect(score("Dyngyldai (live)", "dyngyldai live")).not.toBeNull();
    expect(score("Long concert", "concert long")).not.toBeNull();
    expect(score("Aa-shuu, dekei", "aa shu dek")).not.toBeNull();
    expect(score("Long concert", "long opera")).toBeNull();
    expect(score("Long concert", "ong cert")).toBeNull();
  });
  test("unbroken ranks before in-order, in-order before scattered, whatever the penalty", () => {
    const unbroken = score("The long-concert", "long concert")!;
    const inOrder = score("Long summer concert", "long concert")!;
    const scattered = score("Concert, long", "long concert")!;
    expect(unbroken).toBeLessThan(inOrder);
    expect(inOrder).toBeLessThan(scattered);
    expect(unbroken + 4).toBeLessThan(inOrder);
    expect(inOrder + 4).toBeLessThan(scattered);
  });
  test("highlighting marks each word at a word start", () => {
    expect(highlightHtml("Concert, a longer one", "long concert")).toBe("<mark>Concert</mark>, a <mark>long</mark>er one");
    expect(highlightHtml("Huun-Huur-Tu", "huun huur tu")).toBe("<mark>Huun</mark>-<mark>Huur</mark>-<mark>Tu</mark>");
    expect(textMatches("Huun-Huur-Tu", "huun huur tu")).toBe(true);
    expect(textMatches("Huun live", "huun huur")).toBe(false);
  });
  test("decomposed letters fold like composed ones", () => {
    for (const s of ["Ёлка", "Ой", "piñata"]) expect(foldText(s.normalize("NFD"))).toBe(foldText(s.normalize("NFC")));
    expect(highlightHtml("Ёлка тут".normalize("NFD"), "yolka")).toBe(`<mark>${"Ёлка".normalize("NFD")}</mark> ${"тут"}`);
  });
});

describe("the grid's Artist filters", () => {
  test("two Artists are both applied and both in the address", () => {
    const st = { ...defaultLibraryState(), artists: ["Alash Ensemble", "Khün-Khürtü"] };
    expect(parseLibrarySearch(libraryQuery(st))).toEqual(st);
    const vs = [video("a", "Alash Ensemble"), video("b", "Alash Ensemble", "Khün-Khürtü")];
    expect(filterVideos(vs, st).map((v) => v.id)).toEqual(["b"]);
  });
  test("an underscore in a name survives the address; old addresses still open", () => {
    const st = { ...defaultLibraryState(), artists: ["Snake_Case Band"] };
    expect(parseLibrarySearch(libraryQuery(st))).toEqual(st);
    expect(parseLibrarySearch("?artist=Radik_Tyulush").artists).toEqual(["Radik Tyulush"]);
    expect(hasArtistNamed(video("a", "Snake_Case"), parseLibrarySearch("?artist=Snake_Case").artists[0]!)).toBe(true);
  });
  test("the typed filter and its pill keep a real underscore", () => {
    const token = filterChips(parseQuery("#artist:Snake\\_Case"))[0]!.token;
    expect(parseQuery(token).artists).toEqual(["Snake_Case"]);
  });
});
