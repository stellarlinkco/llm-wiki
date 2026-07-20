/*
 * Consumer-owned connector fixture: no SDK connector, OAuth client, scheduler, or raw evidence
 * is imported into @llm-wiki/sdk. The connector returns normalized observations only.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function runFakeCompanyConnector({ rawEvidenceRoot, cursor }) {
  await mkdir(rawEvidenceRoot, { recursive: true });
  const rawPath = join(rawEvidenceRoot, "company-cursor-42.json");
  await writeFile(rawPath, JSON.stringify({ privateToken: "never-enters-bundle", cursor: "42" }), "utf8");
  return {
    status: "complete",
    cursor: "42",
    warnings: ["one optional profile field was unavailable"],
    rawEvidencePath: rawPath,
    sources: [
      {
        identity: "company:overview",
        resource: "connector://company/overview",
        observedAt: "2026-01-01T00:00:00.000Z",
        input: {
          kind: "text",
          title: "Company Overview",
          contentType: "text/markdown",
          text: "# Company Overview\n\nNorthstar builds enterprise knowledge products.",
          metadata: { category: "company" },
        },
      },
      {
        identity: "company:policy",
        resource: "connector://company/policy",
        observedAt: "2026-01-01T00:00:00.000Z",
        input: {
          kind: "text",
          title: "Company Policy",
          contentType: "text/markdown",
          text: "# Company Policy\n\nInternal policy requires reviewed citations.",
          metadata: { category: "policy" },
        },
      },
    ],
    ...(cursor === undefined ? {} : { priorCursor: cursor }),
  };
}
