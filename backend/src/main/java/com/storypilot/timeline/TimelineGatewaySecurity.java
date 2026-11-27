package com.storypilot.timeline;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.config.http.SessionCreationPolicy;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.web.SecurityFilterChain;
import org.springframework.security.web.authentication.AnonymousAuthenticationFilter;
import org.springframework.web.filter.OncePerRequestFilter;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.List;

final class TimelineGatewaySecurity {
    private TimelineGatewaySecurity() {}

    static SecurityFilterChain gateway(HttpSecurity http, String key) {
        if (!key.isEmpty() && !key.matches("[A-Za-z0-9_-]{32,128}")) {
            throw new IllegalArgumentException("Invalid STORYPILOT_TIMELINE_GATEWAY_KEY");
        }
        return http.securityMatcher("/internal/timeline/**")
            .csrf(csrf -> csrf.disable())
            .sessionManagement(session -> session.sessionCreationPolicy(SessionCreationPolicy.STATELESS))
            .addFilterBefore(new GatewayFilter(key.getBytes(StandardCharsets.UTF_8)), AnonymousAuthenticationFilter.class)
            .authorizeHttpRequests(requests -> requests.anyRequest().authenticated())
            .build();
    }

    private static final class GatewayFilter extends OncePerRequestFilter {
        private final byte[] key;

        GatewayFilter(byte[] key) { this.key = key; }

        @Override
        protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain)
            throws IOException, ServletException {
            String supplied = request.getHeader("X-Timeline-Key");
            String account = request.getHeader("X-Timeline-Account");
            if (key.length == 0 || supplied == null || account == null ||
                !MessageDigest.isEqual(key, supplied.getBytes(StandardCharsets.UTF_8)) ||
                !account.matches("[a-z0-9][a-z0-9._-]{2,47}")) {
                response.sendError(401);
                return;
            }
            var context = SecurityContextHolder.createEmptyContext();
            context.setAuthentication(UsernamePasswordAuthenticationToken.authenticated(account, null, List.of()));
            SecurityContextHolder.setContext(context);
            chain.doFilter(request, response);
        }
    }
}
