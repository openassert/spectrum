// Functions that compiled legacy TypeScript decorators call.
type Decorator = (target: any, key?: any, descriptor?: any) => any;

export function installHelpers(): void {
  const metadata = () => (Reflect as unknown as { metadata?: (key: unknown, value: unknown) => Decorator }).metadata;
  Object.assign(globalThis, {
    babelHelpers: {
      decorate(decorators: Decorator[], target: any, key?: any, descriptor?: any) {
        const isMember = arguments.length > 2;
        let result = !isMember ? target : descriptor === null ? Object.getOwnPropertyDescriptor(target, key) : descriptor;
        for (const decorator of decorators.toReversed()) {
          result = (isMember ? decorator(target, key, result) : decorator(result)) || result;
        }
        if (isMember && result) {
          Object.defineProperty(target, key, result);
        }
        return result;
      },
      decorateParam: (index: number, decorator: Decorator): Decorator => (target, key) => decorator(target, key, index),
      decorateMetadata: (key: unknown, value: unknown) => metadata()?.(key, value) ?? (() => {})
    }
  });
}
