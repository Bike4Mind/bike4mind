import { chatCompletion } from './chatCompletion';
import { subscriberFanout } from './subscriberFanout';
import { cluster } from './vpc';

/**
 * The ECS services the status page ops signals view reports (apps/client/server/admin/statusPage/opsSignalsSources.ts
 * reads Resource.statusEcsServices.list). The service name is the SST component name, as in infra/serviceHealthAlarms.ts.
 * Holding the components keeps this list honest: deleting a service breaks this file at compile time.
 * Not under `sst dev`, where the services run locally and the view reports ECS as not configured.
 */
const SERVICES = [
  { label: 'chat-completion', service: 'ChatCompletion', component: chatCompletion },
  { label: 'subscriber-fanout', service: 'subscriberFanoutV2', component: subscriberFanout },
];

export const statusOpsSignalsForWeb = $dev
  ? { servicesJson: '', permissions: [] }
  : (() => {
      const clusterName = cluster.nodes.cluster.name;
      return {
        servicesJson: $jsonStringify(SERVICES.map(({ label, service }) => ({ label, cluster: clusterName, service }))),
        permissions: [
          {
            actions: ['ecs:DescribeServices'],
            resources: SERVICES.map(
              ({ service }) =>
                $interpolate`arn:${aws.getPartitionOutput().partition}:ecs:${aws.getRegionOutput().region}:${aws.getCallerIdentityOutput().accountId}:service/${clusterName}/${service}`
            ),
          },
        ],
      };
    })();

/**
 * The services as a JSON list, read as Resource.statusEcsServices.list. Linked rather than set in the environment,
 * which the web Lambda keeps under the 4 KB limit (infra/lambdaEnvironmentSize.ts).
 */
export const statusEcsServicesLink = new sst.Linkable('statusEcsServices', {
  properties: { list: statusOpsSignalsForWeb.servicesJson },
});
