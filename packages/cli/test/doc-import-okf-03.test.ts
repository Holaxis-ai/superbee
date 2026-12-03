// The whole `doc import` file on OKF 0.3, the edition `init` creates: source and target both 0.3.
process.env.SUPERBEE_IMPORT_TEST_EDITION = "0.3";
await import("./doc-import.test.js");
