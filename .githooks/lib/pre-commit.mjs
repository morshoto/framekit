import { assertRepositoryConfig } from "../../scripts/check-git-config.mjs";
import { checkStagedContent } from "../../scripts/check-staged-content.mjs";

try {
  assertRepositoryConfig();
  if (checkStagedContent()) console.log("Framekit pre-commit checks passed");
  else process.exitCode = 1;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
