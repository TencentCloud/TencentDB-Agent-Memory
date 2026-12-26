import { describe, expect, it } from "vitest";
import { extOf, formatSpec, isSupportedFormat } from "./format-registry.js";

describe("extOf", () => {
  it("extracts lowercase extensions from POSIX and Windows paths", () => {
    expect(extOf("docs/readme.md")).toBe("md");
    expect(extOf("dir\\sub\\file.PDF")).toBe("pdf");
  });

  it("extracts the extension when a path mixes / and \\ separators", () => {
    expect(extOf("C:\\Users\\alice/docs/readme.md")).toBe("md");
    expect(extOf("dir/sub\\file.pdf")).toBe("pdf");
    expect(extOf("dir\\sub/file.pdf")).toBe("pdf");
  });

  it("keeps dotfiles and extensionless names empty", () => {
    expect(extOf(".md")).toBe("");
    expect(extOf("README")).toBe("");
    expect(extOf("archive.tar.gz")).toBe("gz");
  });

  it("resolves registry lookups for mixed-separator paths", () => {
    expect(formatSpec("C:\\Users\\alice/docs/report.PDF")?.ext).toBe("pdf");
    expect(isSupportedFormat("dir/sub\\file.docx")).toBe(true);
  });
});
