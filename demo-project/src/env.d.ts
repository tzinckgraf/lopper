declare global {
  interface AppEnv {
    readonly REGION: "us-east-1" | "eu-west-1";
    readonly VERSION: string;
  }
}

export {};
