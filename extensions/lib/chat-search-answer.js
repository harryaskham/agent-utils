// Answers one search or read of this machine's chats: JSON on standard input, JSON on standard
// output. chat-search-fleet.js runs it here, and `pi-fleet chats` is it on another machine.
import { answerRequest } from "./chat-search.js";

let input = "";
for await (const chunk of process.stdin.setEncoding("utf8")) input += chunk;
process.stdout.write(`${JSON.stringify(answerRequest(input))}\n`);
