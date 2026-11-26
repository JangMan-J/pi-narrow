import { describe, expect, it } from "vitest";
import { Harness, MemoryStorage, createRegistry, defineExtension, GenerationTask, ToolTask, hook } from "@earendil-works/pi-durable";
import { withVirtualModelRouting } from "@earendil-works/pi-virtual-models";
import { BatonStateDoc } from "@earendil-works/pi-virtual-models/durable";

describe("pi-durable resolves from fork source", () => {
	it("exposes the harness and the migrated virtual-model substrate", () => {
		expect(typeof Harness.open).toBe("function");
		expect(typeof createRegistry).toBe("function");
		expect(typeof defineExtension).toBe("function");
		expect(GenerationTask.definition.version).toBe(3);
		expect(ToolTask.definition.name).toBe("pi.tool");
		expect(typeof hook).toBe("function");
		expect(typeof MemoryStorage).toBe("function");
		expect(BatonStateDoc).toBeDefined();
		expect(typeof withVirtualModelRouting).toBe("function");
	});
});
