package com.storypilot.orchestration;

import io.temporal.activity.ActivityOptions;
import io.temporal.common.RetryOptions;
import io.temporal.workflow.Workflow;
import java.time.Duration;

public class DirectorFlow implements DirectorWorkflow {
    public String infer(String objectKey) {
        var options = ActivityOptions.newBuilder().setTaskQueue("agent-python-v1")
            .setScheduleToCloseTimeout(Duration.ofSeconds(100))
            .setRetryOptions(RetryOptions.newBuilder().setMaximumAttempts(1).build()).build();
        return Workflow.newUntypedActivityStub(options).execute("storypilot.infer", String.class, objectKey);
    }
}
