// Minimal type shim: search-string@3 ships no type declarations.
// API surface verified against node_modules/search-string/dist/node/searchString.js.
declare module "search-string" {
  export interface TextSegment {
    text: string
    negated: boolean
  }

  export interface SearchStringInstance {
    getTextSegments(): TextSegment[]
    getParsedQuery(): Record<string, string[] | { [keyword: string]: string[] }>
    getAllText(): string
    getConditionArray(): Array<{ keyword: string; value: string; negated: boolean }>
    toString(): string
  }

  export function parse(query: string): SearchStringInstance
}
