import { describe, it, expect } from "vitest";
import { companyPhrases, mentionsCompany } from "@/lib/company-match";

describe("companyPhrases", () => {
  it.each([
    ["The Navigator Company", ["navigator"]],
    ["BAE Systems PLC", ["bae"]],
    ["Mota-Engil SGPS", ["mota"]],
    ["Industria de Diseño Textil (Inditex)", ["industria diseno", "inditex"]],
    ["EDP — Energias de Portugal", ["edp"]],
    ["Banco Santander", ["santander"]],
    ["Merck KGaA", ["merck kgaa"]],
    ["L'Oréal", ["loreal"]],
    ["E.ON SE", ["eon"]],
  ])("%s", (name, phrases) => {
    expect(companyPhrases(name)).toEqual(phrases);
  });
});

describe("mentionsCompany", () => {
  it("ignores accents, punctuation and case", () => {
    expect(mentionsCompany("L&#39;Oréal buys a front-row seat", "L'Oréal")).toBe(true);
    expect(mentionsCompany("Rolls Royce wins contract", "Rolls-Royce Holdings")).toBe(true);
  });

  it("matches whole words only", () => {
    expect(mentionsCompany("Engineering firms rally", "Engie")).toBe(false);
    expect(mentionsCompany("Current trends in energy", "REN — Redes Energéticas Nacionais")).toBe(false);
  });

  it("does not confuse companies that share a first word", () => {
    expect(mentionsCompany("Merck's Keytruda wins FDA nod", "Merck KGaA")).toBe(false);
    expect(mentionsCompany("Deutsche Telekom raises outlook", "Deutsche Bank AG")).toBe(false);
  });
});
