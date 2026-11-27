package com.storypilot.orchestration;

import io.temporal.workflow.WorkflowInterface;
import io.temporal.workflow.WorkflowMethod;

@WorkflowInterface
public interface DirectorWorkflow {
    @WorkflowMethod String infer(String objectKey);
}
