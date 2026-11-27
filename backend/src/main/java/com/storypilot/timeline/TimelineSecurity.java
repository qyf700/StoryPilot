package com.storypilot.timeline;

import org.springframework.boot.autoconfigure.condition.ConditionalOnWebApplication;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.core.annotation.Order;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.web.SecurityFilterChain;

@Configuration(proxyBeanMethods = false)
@ConditionalOnWebApplication(type = ConditionalOnWebApplication.Type.SERVLET)
class TimelineSecurity {
    @Bean
    @Order(1)
    SecurityFilterChain timelineGateway(HttpSecurity http,
        @Value("${STORYPILOT_TIMELINE_GATEWAY_KEY:}") String key) {
        return TimelineGatewaySecurity.gateway(http, key);
    }

    @Bean
    SecurityFilterChain timelineSecurityFilterChain(HttpSecurity http) {
        return http.authorizeHttpRequests(requests -> requests.anyRequest().authenticated())
            .formLogin(Customizer.withDefaults())
            .httpBasic(Customizer.withDefaults())
            .build();
    }
}
