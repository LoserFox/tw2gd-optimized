/// <reference path="../../node_modules/@turbowarp/types-tw/index.d.ts" />

declare module 'scratch-vm/src/virtual-machine.js' {
  const VM: new () => any;
  export default VM;
}

declare module 'scratch-vm/src/engine/thread.js' {
  export default class Thread {
    static STATUS_RUNNING: number;
    static STATUS_PROMISE_WAIT: number;
    static STATUS_YIELD: number;
    static STATUS_YIELD_TICK: number;
    static STATUS_DONE: number;
    id: string;
    topBlock: string | null;
    target: any;
    blockContainer: any;
    stack: string[];
    status: number;
    warpMode: boolean;
    justReported: any;
    isCompiled: boolean;
    procedures: Record<string, any>;
    constructor(firstBlock?: string | null);
    goToNextBlock(): void;
    getCompiledScript(name?: string): any;
  }
}

declare module 'scratch-vm/src/compiler/enums.js' {
  const enums: {
    InputType: Record<string, number>;
    InputOpcode: Record<string, number>;
    StackOpcode: Record<string, number>;
    CompatibilityLayer: Record<string, any>;
  };
  export default enums;
}

declare module 'scratch-vm/src/serialization/sb3.js' {
  const sb3: {
    deserialize(
      json: { targets: any[]; extensions?: any[]; monitors?: any[]; meta?: any },
      runtime: any,
      zip?: any,
      isSingleSprite?: boolean,
    ): Promise<{ targets: any[]; extensions: any }>;
  };
  export default sb3;
}

declare module 'scratch-vm/src/compiler/irgen.js' {
  const irgen: {
    IRGenerator: new (thread: any) => {
      generate(): any;
    };
  };
  export default irgen;
}

declare module 'scratch-vm/src/extensions/scratch3_pen/index.js' {
  export default class Scratch3PenBlocks {
    constructor(runtime: any);
    [key: string]: any;
  }
}
