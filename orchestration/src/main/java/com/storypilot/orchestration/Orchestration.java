package com.storypilot.orchestration;

import io.temporal.api.enums.v1.WorkflowIdReusePolicy;
import io.temporal.client.*;
import io.temporal.serviceclient.WorkflowServiceStubs;
import io.temporal.serviceclient.WorkflowServiceStubsOptions;
import io.temporal.worker.WorkerFactory;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;
import software.amazon.awssdk.core.sync.RequestBody;
import software.amazon.awssdk.regions.Region;
import software.amazon.awssdk.services.s3.S3Client;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.Duration;
import java.util.HexFormat;
import java.util.UUID;

@SpringBootApplication
@RestController
public class Orchestration {
    private final String key = System.getenv("STORYPILOT_AGENT_KEY");
    private final String bucket = System.getenv("STORYPILOT_S3_BUCKET");
    private final S3Client s3;
    private final WorkflowClient client;
    private final WorkerFactory workers;

    public Orchestration() {
        if (key == null || !key.matches("[a-zA-Z0-9_-]{32,128}")) throw new IllegalArgumentException("Configure agent key");
        var storage = S3Client.builder()
            .serviceConfiguration(software.amazon.awssdk.services.s3.S3Configuration.builder()
                .pathStyleAccessEnabled(true).chunkedEncodingEnabled(false).build())
            .requestChecksumCalculation(software.amazon.awssdk.core.checksums.RequestChecksumCalculation.WHEN_REQUIRED)
            .region(Region.of(System.getenv().getOrDefault("AWS_REGION","us-east-1")));
        var endpoint = System.getenv("STORYPILOT_S3_ENDPOINT");
        if (endpoint != null && !endpoint.isBlank()) storage.endpointOverride(URI.create(endpoint));
        s3 = storage.build();
        var service = WorkflowServiceStubs.newServiceStubs(WorkflowServiceStubsOptions.newBuilder()
            .setTarget(System.getenv("STORYPILOT_TEMPORAL_ADDRESS")).build());
        client = WorkflowClient.newInstance(service,WorkflowClientOptions.newBuilder()
            .setNamespace(System.getenv().getOrDefault("STORYPILOT_TEMPORAL_NAMESPACE","default")).build());
        workers = WorkerFactory.newInstance(client);
        workers.newWorker("director-java-v1").registerWorkflowImplementationTypes(DirectorFlow.class);
        workers.start();
    }

    private boolean authorized(HttpServletRequest request) {
        String supplied = request.getHeader("Authorization");
        return supplied != null && MessageDigest.isEqual(("Bearer "+key).getBytes(StandardCharsets.UTF_8),
            supplied.getBytes(StandardCharsets.UTF_8));
    }

    @GetMapping("/internal/readiness")
    public ResponseEntity<java.util.Map<String,Boolean>> ready(HttpServletRequest request) {
        if (!authorized(request)) return ResponseEntity.status(401).build();
        s3.headBucket(r->r.bucket(bucket));
        var query = io.temporal.api.workflowservice.v1.DescribeTaskQueueRequest.newBuilder()
            .setNamespace(client.getOptions().getNamespace())
            .setTaskQueue(io.temporal.api.taskqueue.v1.TaskQueue.newBuilder().setName("agent-python-v1"))
            .setTaskQueueType(io.temporal.api.enums.v1.TaskQueueType.TASK_QUEUE_TYPE_ACTIVITY).build();
        var status = client.getWorkflowServiceStubs().blockingStub().withDeadlineAfter(2,java.util.concurrent.TimeUnit.SECONDS)
            .describeTaskQueue(query);
        boolean ready = status.getPollersList().stream().anyMatch(p -> p.getLastAccessTime().getSeconds() >=
            java.time.Instant.now().getEpochSecond()-180);
        return ResponseEntity.status(ready?200:503).body(java.util.Map.of("ready",ready));
    }

    @PostMapping(path="/v1/chat/completions",produces="application/json")
    public ResponseEntity<byte[]> infer(HttpServletRequest request) throws Exception {
        if (!authorized(request)) return ResponseEntity.status(401).build();
        var id = UUID.fromString(request.getHeader("Idempotency-Key"));
        byte[] body = request.getInputStream().readNBytes(12*1024*1024+1);
        if (body.length > 12*1024*1024) return ResponseEntity.status(413).build();
        String digest = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(body));
        String input = "agent/"+id+"/"+digest+".json";
        // A receipt keeps the operation bound to its input even after workflow history expires.
        String receipt = "agent/"+id+"/request.sha256";
        try {
            s3.putObject(r->r.bucket(bucket).key(receipt).ifNoneMatch("*"),RequestBody.fromString(digest));
        } catch (software.amazon.awssdk.services.s3.model.S3Exception conflict) {
            if (conflict.statusCode()!=412) throw conflict;
            var saved=s3.getObjectAsBytes(r->r.bucket(bucket).key(receipt)).asUtf8String();
            if (!digest.equals(saved)) return ResponseEntity.status(409).build();
        }
        String resultKey=input+".result";
        try {
            return response(resultKey);
        } catch (software.amazon.awssdk.services.s3.model.S3Exception missing) {
            if (missing.statusCode()!=404) throw missing;
        }
        s3.putObject(r->r.bucket(bucket).key(input), RequestBody.fromBytes(body));
        var options = WorkflowOptions.newBuilder().setWorkflowId("director-"+id).setTaskQueue("director-java-v1")
            .setWorkflowExecutionTimeout(Duration.ofSeconds(110))
            .setWorkflowIdReusePolicy(WorkflowIdReusePolicy.WORKFLOW_ID_REUSE_POLICY_REJECT_DUPLICATE).build();
        var wf = client.newWorkflowStub(DirectorWorkflow.class,options);
        try { WorkflowClient.start(wf::infer,input); }
        catch (WorkflowExecutionAlreadyStarted existing) { /* reconnect to the original execution */ }
        var handle = client.newUntypedWorkflowStub("director-"+id);
        String result = handle.getResult(String.class);
        if (!result.equals(input+".result")) return ResponseEntity.status(409).build();
        return response(result);
    }

    private ResponseEntity<byte[]> response(String result) {
        var response = s3.getObjectAsBytes(r->r.bucket(bucket).key(result));
        int status = Integer.parseInt(response.response().metadata().get("http-status"));
        return ResponseEntity.status(status).body(response.asByteArray());
    }

    public static void main(String[] args) { SpringApplication.run(Orchestration.class,args); }
}
