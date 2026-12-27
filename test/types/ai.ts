import type { InferToolInput } from "ai";
import { expectTypeOf } from "vite-plus/test";
import type { explorersAiTools, ExplorersToolName } from "../../src/ai.ts";

type Tools = ReturnType<typeof explorersAiTools>;
type Block = InferToolInput<Tools["explorers_block"]>;
type Balance = InferToolInput<Tools["explorers_balance"]>;

expectTypeOf<"explorers_typo">().not.toExtend<ExplorersToolName>();
expectTypeOf<Block["blockNumber"]>().toBeNumber();
expectTypeOf<Balance["address"]>().toBeString();
expectTypeOf<InferToolInput<Tools["explorers_balance_many"]>["addresses"]>().toEqualTypeOf<
  string[]
>();
