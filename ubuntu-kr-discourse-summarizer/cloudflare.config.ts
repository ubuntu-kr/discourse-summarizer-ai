import { bindings, defineConfig, triggers } from "cf/config";

export default defineConfig({
	worker: {
		name: "ubuntu-kr-discourse-summarizer",
		compatibilityDate: "2026-03-29",
		compatibilityFlags: [
			"nodejs_compat",
		],
		entrypoint: "src/index.ts",
		observability: {
			enabled: true,
		},
		triggers: [
			triggers.scheduled({
				schedule: "0 */3 * * *",
			}),
			triggers.queue({
				name: "ubuntu-kr-discourse-summarizer-jobs",
				maxBatchSize: 1,
				maxBatchTimeout: 0,
				maxRetries: 2,
			}),
		],
		env: {
			AI_MODEL: bindings.text("@cf/google/gemma-4-26b-a4b-it"),
			JOB_QUEUE: bindings.queue({
				name: "ubuntu-kr-discourse-summarizer-jobs",
			}),
			DB: bindings.d1({
				name: "ubuntu-kr-discourse-summarizer",
				id: "33343900-85ab-4f69-acbf-d55c526c001f",
			}),
			AI: bindings.ai({}),
		},
	},
});
