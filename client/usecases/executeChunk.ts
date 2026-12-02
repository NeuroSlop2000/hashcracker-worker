import { Chunk } from "../domain/entities"
import {
    HashcatRunner,
    HashcatProgress,
    HashcatResult,
} from "../ports/HashcatRunner"

export class ExecuteChunkUseCase {
    constructor(private readonly runner: HashcatRunner) {}

    async execute(
        chunk: Chunk,
    ): Promise<AsyncGenerator<HashcatProgress, HashcatResult, undefined>> {
        //Promise<HashcatResult> {
        const generator = this.runner.run(chunk)
        let result: HashcatResult = { found: false, progress: [] }

        // for await (const progress of generator) {
        //   // In real implementation, we'd send progress to server here
        //   // But that's the adapter's responsibility
        //   result.progress.push(progress);
        // }

        // The generator returns the final result
        return generator
    }
}
