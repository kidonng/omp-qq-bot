import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Effect, Layer, Option } from "effect";
import { FetchHttpClient } from "effect/http";
import { DeliveryService } from "./bridge/delivery.ts";
import { BridgeRouter } from "./bridge/router.ts";
import { WorkerManager } from "./bridge/worker.ts";
import { AppConfig } from "./config.ts";
import { DatabaseLive } from "./db/client.ts";
import { BridgeStore } from "./db/store.ts";
import { InboundMediaService } from "./media/inbound.ts";
import { QQAuth } from "./qq/auth.ts";
import { QQGateway } from "./qq/gateway.ts";
import { QQRest } from "./qq/rest.ts";
import { QQUploader } from "./qq/upload.ts";

const ConfigLive = AppConfig.layer.pipe(Layer.provide(BunServices.layer));

const BaseLive = Layer.mergeAll(
  ConfigLive,
  BunServices.layer,
  FetchHttpClient.layer,
);

const StoreLive = BridgeStore.layer.pipe(
  Layer.provide(DatabaseLive),
  Layer.provide(BaseLive),
);

const QQAuthLive = QQAuth.layer.pipe(Layer.provide(BaseLive));

const QQRestLive = QQRest.layer.pipe(
  Layer.provide(QQAuthLive),
  Layer.provide(BaseLive),
);

const QQUploaderLive = QQUploader.layer.pipe(
  Layer.provide(QQRestLive),
  Layer.provide(BaseLive),
);

const InboundMediaLive = InboundMediaService.layer.pipe(
  Layer.provide(QQAuthLive),
  Layer.provide(BaseLive),
);

const QQGatewayLive = QQGateway.layer.pipe(
  Layer.provide(QQRestLive),
  Layer.provide(QQAuthLive),
  Layer.provide(BaseLive),
);

const DeliveryLive = DeliveryService.layer.pipe(
  Layer.provide(QQUploaderLive),
  Layer.provide(QQRestLive),
  Layer.provide(StoreLive),
  Layer.provide(BaseLive),
);

const WorkerManagerLive = WorkerManager.layer.pipe(
  Layer.provide(DeliveryLive),
  Layer.provide(InboundMediaLive),
  Layer.provide(QQUploaderLive),
  Layer.provide(StoreLive),
  Layer.provide(BaseLive),
);

const RouterLive = BridgeRouter.layer.pipe(
  Layer.provide(WorkerManagerLive),
  Layer.provide(QQGatewayLive),
  Layer.provide(StoreLive),
  Layer.provide(BaseLive),
);

const AppLive = Layer.mergeAll(
  BaseLive,
  StoreLive,
  QQGatewayLive,
  DeliveryLive,
  WorkerManagerLive,
  RouterLive,
);

const program = Effect.gen(function* () {
  const config = yield* AppConfig;
  const gateway = yield* QQGateway;
  const delivery = yield* DeliveryService;
  const router = yield* BridgeRouter;

  yield* Effect.logInfo(
    `Starting omp-qq-bot (appId=${config.qq.appId}, profile=${Option.getOrElse(config.omp.profile, () => "default")}, spawnerSocket=${Option.getOrElse(config.omp.spawnerSocket, () => "local")}, rpcMode=${config.omp.rpcMode}, noUi=${config.omp.noUi}, workspaceAllowAnyPath=${config.storage.workspaceAllowAnyPath}, markdown=${config.qq.markdownSupport}, inlineKeyboard=${config.qq.inlineKeyboard}, allowedUsers=${config.qq.allowedUsers.size}, allowedGroups=${config.qq.allowedGroups.size}, allowedGroupMembers=${config.qq.allowedGroupMembers.size})`,
  );

  yield* Effect.all([delivery.run, router.run, gateway.run], {
    concurrency: "unbounded",
  });
});

program.pipe(Effect.provide(AppLive), BunRuntime.runMain);
