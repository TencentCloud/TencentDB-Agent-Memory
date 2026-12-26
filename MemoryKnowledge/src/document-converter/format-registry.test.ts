import { afterEach, describe, expect, it } from "vitest";
import {
  converterOf,
  extOf,
  formatSpec,
  isSupportedFormat,
  maxBytesForExt,
  maxBytesOf,
  previewModeOf,
  sizeTierOf,
} from "./format-registry.js";
import { registerConverter, resetConverters, resolveConverter } from "./registry.js";

describe("extOf", () => {
  it("extracts lowercase extensions for bare filenames, POSIX paths, and Windows paths", () => {
    expect(extOf("readme.md")).toBe("md");
    expect(extOf("REPORT.PDF")).toBe("pdf");
    expect(extOf("docs/guide/readme.md")).toBe("md");
    expect(extOf("C:\\Users\\alice\\docs\\readme.md")).toBe("md");
    expect(extOf("my.report.v2.DOCX")).toBe("docx");
  });

  it("handles mixed forward-slash and backslash path separators", () => {
    expect(extOf("C:\\Users\\alice/docs/readme.md")).toBe("md");
    expect(extOf("a\\b/c.docx")).toBe("docx");
    expect(extOf("dir/sub\\file.pdf")).toBe("pdf");
    expect(extOf("a/b\\c/d.XLSX")).toBe("xlsx");
    expect(extOf("C:\\文档/设计/架构.MD")).toBe("md");
  });

  it("returns empty string for extensionless names, dotfiles, trailing dots, and directory paths", () => {
    expect(extOf("")).toBe("");
    expect(extOf("README")).toBe("");
    expect(extOf("v1.0/README")).toBe("");
    expect(extOf("v1.0\\README")).toBe("");
    expect(extOf("dir.v1\\sub.v2/Makefile")).toBe("");
    expect(extOf(".md")).toBe("");
    expect(extOf("dir/.gitignore")).toBe("");
    expect(extOf("C:\\proj/.md")).toBe("");
    expect(extOf("file.")).toBe("");
    expect(extOf("dir.md/")).toBe("");
    expect(extOf("dir.md\\")).toBe("");
  });

  it("extracts extension from multi-dot hidden files", () => {
    expect(extOf("dir/.config.json")).toBe("json");
    expect(extOf("C:\\proj/.archive.tar.gz")).toBe("gz");
  });
});

describe("format-registry derived helpers with mixed separators", () => {
  afterEach(() => {
    resetConverters();
  });

  it("resolves format spec, tier, maxBytes, preview mode, and converter consistently", () => {
    const mixedDocx = "C:\\Users\\alice/docs/report.docx";
    expect(formatSpec(mixedDocx)?.ext).toBe("docx");
    expect(isSupportedFormat(mixedDocx)).toBe(true);
    expect(sizeTierOf(mixedDocx)).toBe("binary");
    expect(maxBytesOf(mixedDocx)).toBe(maxBytesForExt("docx"));
    expect(previewModeOf(mixedDocx)).toBe("client");
    expect(converterOf(mixedDocx)).toBe("officeparser");

    const mixedMd = "C:\\Users\\alice/docs/readme.md";
    expect(previewModeOf(mixedMd)).toBe("markdown");
    expect(converterOf(mixedMd)).toBe("passthrough");

    const mixedPdf = "dir/sub\\spec.pdf";
    registerConverter({
      id: "officeparser",
      extensions: ["pdf", "docx"],
      toSourceText: async () => ({ text: "", converterId: "officeparser", warnings: [] }),
    });
    expect(resolveConverter(mixedPdf)?.id).toBe("officeparser");
  });
});
