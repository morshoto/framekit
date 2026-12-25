// Restrict the local demonstration to standard input/output.
const fs = require("node:fs");
const write = s => fs.appendFileSync(process.env.FRAMEKIT_TUTORIAL_GUARD, s+"\n");
write("guard active");
require("node:net").Socket.prototype.connect = function () {
  write("outbound attempt blocked");
  throw new Error("This tutorial permits only local stdio");
};
