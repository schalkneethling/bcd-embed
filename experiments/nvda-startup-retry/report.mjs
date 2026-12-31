import { readFileSync } from "node:fs";

const { suites } = JSON.parse(readFileSync("results.json", "utf8"));
for (const { tests } of suites.flatMap((suite) => suite.specs)) {
  for (const { status, results } of tests) {
    console.log(`Outcome: ${status}, attempts: ${results.length}`);
    for (const { retry, status, duration, errors } of results) {
      console.log(`Attempt ${retry + 1}: ${status} after ${duration} ms`);
      for (const { message } of errors) console.log(JSON.stringify(message.slice(0, 400)));
    }
  }
}
