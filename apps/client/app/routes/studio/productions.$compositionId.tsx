import ProductionEditorPage from '@client/app/components/Studio/productions/ProductionEditorPage';
import StudioFeatureGate from '@client/app/components/Studio/v2/StudioFeatureGate';

const StudioProductionEditorRoute = ({
  compositionId,
  directSessionId,
}: {
  compositionId: string;
  directSessionId?: string;
}) => (
  <StudioFeatureGate feature="productions">
    <ProductionEditorPage compositionId={compositionId} directSessionId={directSessionId} />
  </StudioFeatureGate>
);

export default StudioProductionEditorRoute;
