import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { AudioEngine } from "../src/web/audioEngine";

// Just enough of Web Audio to build the chain and read back how its nodes are wired.
class Node {
  channelCount = 2;
  channelCountMode = "max";
  channelInterpretation = "speakers";
  to: Node[] = [];
  connect(n: Node) { this.to.push(n); return n; }
  disconnect() {}
}
const param = () => ({ value: 0, setTargetAtTime() {} });
const node = (extra: object = {}) => Object.assign(new Node(), extra);

let source: Node;
let splitters: Node[] = [];
class FakeAudioContext {
  currentTime = 0;
  destination = node();
  resume = async () => {};
  createMediaElementSource = () => (source = node());
  createGain = () => node({ gain: param() });
  createChannelSplitter = () => { const n = node(); splitters.push(n); return n; };
  createChannelMerger = () => node();
  createAnalyser = () => node({ fftSize: 2048, frequencyBinCount: 1024 });
  createBiquadFilter = () => node({ frequency: param(), Q: param(), gain: param() });
  createDynamicsCompressor = () => node({ threshold: param(), knee: param(), ratio: param(), attack: param(), release: param() });
}

const g = globalThis as { AudioContext?: unknown };
const real = g.AudioContext;
beforeAll(() => { g.AudioContext = FakeAudioContext; });
afterAll(() => { g.AudioContext = real; });

describe("audio chain input", () => {
  // A splitter passes channels through unmixed, so a one-channel recording would reach the left side only (#326).
  test("a mono source is upmixed to both channels before it is split", () => {
    AudioEngine.for({ addEventListener() {} } as unknown as HTMLMediaElement);
    const pre = source.to[0]!;
    expect(pre.to).toContain(splitters[0]!);
    expect([pre.channelCount, pre.channelCountMode, pre.channelInterpretation]).toEqual([2, "explicit", "speakers"]);
  });
});
